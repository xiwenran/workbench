use super::{
    handoff::{directory_id, inbox, matched, trusted_directory, READY, RECEIVER},
    is_thread_id, read_scoped_bytes, text, view, FILE, MAX_STATUS,
};
use crate::{conversations::wechat, workspace::write_record_checked_with_limit};
use cap_fs_ext::DirExt;
use cap_std::fs::Dir;
use serde_json::{json, Value};
use std::{error::Error, fmt::Write, io, path::Path, sync::atomic::Ordering};

const CHANGED: &str = "微信接收授权、原批次或工作台目录已变化";
const PROOF: &str = "微信整理文件或来源校验不符";

pub(super) fn advance(backend: &super::super::Backend) -> Result<(), Box<dyn Error>> {
    let engine = &backend.engine;
    let _guard = backend.native_mutation.try_lock();
    if _guard.is_err() || backend.closing.load(Ordering::Acquire) {
        return Ok(());
    }
    advance_with(
        &engine.app_data,
        &engine.home,
        || {
            let account = engine.request("account/read", json!({"refreshToken":false}))?;
            Ok(matches!(
                account["account"]["type"].as_str(),
                Some("chatgpt" | "apiKey")
            ))
        },
        |cwd, batch| wechat::start(engine, engine.server()?.as_ref(), cwd, batch),
        |thread, batch, body, allowed| {
            wechat::submit_first(
                engine,
                engine.server()?.as_ref(),
                thread,
                batch,
                body,
                || {
                    if backend.closing.load(Ordering::Acquire) {
                        return Err("工作台正在关闭".into());
                    }
                    allowed()
                },
            )
        },
        |thread, batch, turn| wechat::first_result(engine, thread, batch, turn),
    )
}

fn advance_with(
    app: &Path,
    home: &Path,
    account_ready: impl FnOnce() -> Result<bool, String>,
    start: impl FnOnce(&Path, &str) -> Result<String, String>,
    submit: impl FnOnce(&str, &str, &str, &dyn Fn() -> Result<(), String>) -> Result<String, String>,
    first_result: impl FnOnce(&str, &str, &str) -> Result<Option<&'static str>, String>,
) -> Result<(), Box<dyn Error>> {
    let app_dir = trusted_directory(app)?;
    let Some(mut previous) = read_scoped_bytes(&app_dir, FILE, MAX_STATUS)? else {
        return Ok(());
    };
    let mut state: Value = serde_json::from_slice(&previous).map_err(|_| "微信接收记录格式有误")?;
    if state["enabled"] != true {
        return Ok(());
    }
    view(&state)?;
    let rows = state["tasks"].as_array().ok_or(PROOF)?;
    let incomplete = rows
        .iter()
        .position(|row| row["nativeAnalysis"] == true && row["state"] == "submitting");
    let analysing = rows.iter().position(|row| {
        row["nativeAnalysis"] == true
            && matches!(row["state"].as_str(), Some("analysing" | "needs_answer"))
    });
    let waiting = rows
        .iter()
        .any(|row| row["nativeAnalysis"] == true && row["state"] == "needs_answer");
    let has_candidate = rows.iter().any(|row| {
        row["state"] == "received" && row["preparedImport"].is_object() && row["threadId"].is_null()
    });
    if incomplete.is_none() && analysing.is_none() && (waiting || !has_candidate) {
        return Ok(());
    }

    let root = inbox(home)?;
    let descriptor = read_scoped_bytes(&root, RECEIVER, 4096)?;
    if !matched(&root, &state, descriptor.as_deref())? {
        return Ok(());
    }
    let app_id = directory_id(&app_dir)?;
    let root_id = directory_id(&root)?;
    let authorized = |before: &[u8]| -> io::Result<()> {
        let current_app = trusted_directory(app)?;
        let current_inbox = inbox(home)?;
        if directory_id(&current_app)? != app_id
            || directory_id(&current_inbox)? != root_id
            || read_scoped_bytes(&current_app, FILE, MAX_STATUS)?.as_deref() != Some(before)
            || read_scoped_bytes(&current_inbox, RECEIVER, 4096)? != descriptor
        {
            return Err(io::Error::other(CHANGED));
        }
        Ok(())
    };
    if let Some(index) = incomplete {
        state["tasks"][index]["state"] = "uncertain".into();
        save(&app_dir, &state, &mut previous, authorized)?;
        return Ok(());
    }
    if let Some(index) = analysing {
        let row = &state["tasks"][index];
        let id = task_id(row, "id")?;
        let thread = task_id(row, "threadId")?;
        let turn = task_id(row, "turnId")?;
        if let Some(result) =
            first_result(thread, id, turn)?.filter(|result| row["state"] != *result)
        {
            state["tasks"][index]["state"] = result.into();
            save(&app_dir, &state, &mut previous, authorized)?;
        }
        return Ok(());
    }
    if waiting {
        return Ok(());
    }
    let mut selected = None;
    for (index, row) in rows.iter().enumerate().rev().filter(|(_, row)| {
        row["state"] == "received" && row["preparedImport"].is_object() && row["threadId"].is_null()
    }) {
        let id = task_id(row, "id")?;
        let batch = match root.open_dir_nofollow(id) {
            Ok(batch) => batch,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        let Some(ready) = read_scoped_bytes(&batch, READY, 4096)? else {
            continue;
        };
        let marker: Value = serde_json::from_slice(&ready).map_err(|_| CHANGED)?;
        if marker["version"] == 1 && marker["activation"] == state["activation"] {
            selected = Some((index, id.to_owned(), batch, ready));
            break;
        }
    }
    let Some((index, id, batch, ready)) = selected else {
        return Ok(());
    };
    let row = &state["tasks"][index];
    let batch_id = directory_id(&batch)?;
    let batch_current = |before: &[u8]| -> io::Result<()> {
        authorized(before)?;
        if directory_id(&root.open_dir_nofollow(&id)?)? != batch_id
            || read_scoped_bytes(&batch, READY, 4096)?.as_deref() != Some(&ready)
        {
            return Err(io::Error::other(CHANGED));
        }
        Ok(())
    };
    let digest = row["digest"]
        .as_str()
        .filter(|digest| text::valid_digest(digest))
        .ok_or(PROOF)?;
    let duplicate = rows.iter().find(|other| {
        let submitted = match other["state"].as_str() {
            Some("failed") => other["turnId"].as_str().is_some_and(is_thread_id),
            Some("submitting" | "analysing" | "needs_answer" | "replied" | "uncertain") => true,
            _ => false,
        };
        other["id"] != id
            && other["digest"] == digest
            && submitted
            && (other["threadId"].is_string() || other["nativeAnalysis"] == true)
    });
    if let Some(other) = duplicate {
        let duplicate_id = other["id"].clone();
        state["tasks"][index]["state"] = "duplicate".into();
        state["tasks"][index]["duplicateOf"] = duplicate_id;
        save(&app_dir, &state, &mut previous, batch_current)?;
        return Ok(());
    }
    batch_current(&previous)?;
    if !account_ready()? {
        return Ok(());
    }
    let (cwd, body) = match prepared_body(&app_dir, app, &id, row) {
        Ok(material) => material,
        Err(error) => {
            state["tasks"][index]["state"] = "failed".into();
            save(&app_dir, &state, &mut previous, batch_current)?;
            return Err(error);
        }
    };
    state["tasks"][index]["state"] = "submitting".into();
    state["tasks"][index]["nativeAnalysis"] = true.into();
    save(&app_dir, &state, &mut previous, batch_current)?;
    batch_current(&previous)?;
    let result = start(&cwd, &id).and_then(|thread| {
        if !is_thread_id(&thread) {
            return Err(PROOF.into());
        }
        state["tasks"][index]["threadId"] = thread.as_str().into();
        save(&app_dir, &state, &mut previous, batch_current).map_err(|error| error.to_string())?;
        let proof = || batch_current(&previous).map_err(|error| error.to_string());
        submit(&thread, &id, &body, &proof)
    });
    match result {
        Ok(turn) if is_thread_id(&turn) => {
            state["tasks"][index]["turnId"] = turn.into();
            state["tasks"][index]["state"] = "analysing".into();
        }
        _ => {
            state["tasks"][index]["state"] = "uncertain".into();
        }
    }
    save(&app_dir, &state, &mut previous, batch_current)?;
    Ok(())
}

fn task_id<'a>(row: &'a Value, key: &str) -> Result<&'a str, Box<dyn Error>> {
    row[key]
        .as_str()
        .filter(|id| is_thread_id(id))
        .ok_or_else(|| PROOF.into())
}

fn prepared_body(
    root: &Dir,
    app: &Path,
    id: &str,
    row: &Value,
) -> Result<(std::path::PathBuf, String), Box<dyn Error>> {
    let task = root
        .open_dir_nofollow("wechat-chat-tasks")?
        .open_dir_nofollow(id)?;
    let prepared = &row["preparedImport"];
    if prepared["version"] != 1 || prepared["directory"] != "import-rust" {
        return Err(PROOF.into());
    }
    let source_hash = prepared["sourceSha256"]
        .as_str()
        .filter(|value| text::valid_digest(value))
        .ok_or(PROOF)?;
    if row["digest"] != text::sha(source_hash.as_bytes()) {
        return Err(PROOF.into());
    }
    let dir = task.open_dir_nofollow("import-rust")?;
    let manifest = read_scoped_bytes(&dir, "manifest.json", 64 * 1024)?.ok_or(PROOF)?;
    if prepared["manifestSha256"] != text::sha(&manifest) {
        return Err(PROOF.into());
    }
    let proof: Value = serde_json::from_slice(&manifest).map_err(|_| PROOF)?;
    if proof["schema_version"] != 1
        || proof["source_sha256"] != source_hash
        || !proof["sources"]
            .as_array()
            .is_some_and(|sources| sources.len() == 1)
        || proof["sources"][0]["file"] != "source-001.txt"
    {
        return Err(PROOF.into());
    }
    let bytes = read_scoped_bytes(&dir, "source-001.txt", text::MAX_TEXT as u64)?.ok_or(PROOF)?;
    if proof["sources"][0]["utf8_sha256"] != text::sha(&bytes) {
        return Err(PROOF.into());
    }
    let source = std::str::from_utf8(&bytes).map_err(|_| PROOF)?;
    let mut result = String::from("来源 source-001.txt\n");
    let mut count = result.len();
    for (line, value) in source
        .replace("\r\n", "\n")
        .split_terminator(['\r', '\n', '\u{0085}', '\u{2028}', '\u{2029}'])
        .enumerate()
    {
        count += value.encode_utf16().count().saturating_add(10);
        if count > 249_000 {
            return Err("聊天文字较多，请分批分享。原文件已保留。".into());
        }
        writeln!(result, "{}\t{}", line + 1, value)?;
    }
    Ok((app.join("wechat-chat-tasks").join(id), result))
}

fn save(
    root: &Dir,
    state: &Value,
    previous: &mut Vec<u8>,
    allowed: impl FnOnce(&[u8]) -> io::Result<()>,
) -> Result<(), Box<dyn Error>> {
    let next = serde_json::to_vec(state)?;
    if next.len() as u64 > MAX_STATUS {
        return Err("微信接收记录超过容量限制".into());
    }
    write_record_checked_with_limit(root, FILE, &next, Some(previous), MAX_STATUS, || {
        allowed(previous)
    })?;
    *previous = next;
    Ok(())
}

#[test]
fn wechat_import_analysis_binds_the_first_turn_and_does_not_replay_uncertain_submissions() {
    use std::{cell::Cell, fs};
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let app = root.join("app");
    let home = root.join("home");
    let inbox = home.join("Downloads/微信聊天分析/工作台");
    let batch = "00000000-0000-4000-8000-000000000011";
    let epoch = "00000000-0000-4000-8000-000000000012";
    let thread = "00000000-0000-4000-8000-000000000013";
    let turn = "00000000-0000-4000-8000-000000000014";
    let old = "00000000-0000-4000-8000-000000000015";
    let work = app.join("wechat-chat-tasks").join(batch);
    let parsed = work.join("import-rust");
    fs::create_dir_all(&parsed).unwrap();
    fs::create_dir_all(inbox.join(batch)).unwrap();
    fs::create_dir_all(inbox.join(old)).unwrap();
    let receiver = json!({"version":1,"enabled":true,"bundleId":"com.xili.contentworkbench","activation":epoch});
    fs::write(inbox.join(RECEIVER), receiver.to_string()).unwrap();
    fs::write(
        inbox.join(batch).join(READY),
        json!({"version":1,"activation":epoch}).to_string(),
    )
    .unwrap();
    fs::write(
        inbox.join(old).join(READY),
        json!({"version":1,"activation":old}).to_string(),
    )
    .unwrap();
    let data = "合成聊天样本\r\n第二行\n";
    let material = text::sha(data.as_bytes());
    let manifest = json!({"schema_version":1,"source_sha256":material,
        "sources":[{"file":"source-001.txt","utf8_sha256":material}]})
    .to_string();
    fs::write(parsed.join("source-001.txt"), data).unwrap();
    fs::write(parsed.join("manifest.json"), &manifest).unwrap();
    let receipt_path = app.join(FILE);
    let task = |id| {
        json!({"id":id,"receivedAt":"2026-11-19T00:00:00Z","state":"received",
        "digest":text::sha(material.as_bytes()),"preparedImport":{"version":1,"directory":"import-rust",
        "sourceSha256":material,"manifestSha256":text::sha(manifest.as_bytes())}})
    };
    let state = json!({"enabled":true,"activation":epoch,"tasks":[task(batch),task(old),
        {"id":"00000000-0000-4000-8000-000000000016","receivedAt":"2026-11-19T00:00:00Z","state":"needs_answer"}]});
    fs::write(&receipt_path, state.to_string()).unwrap();
    let read = || serde_json::from_slice::<Value>(&fs::read(&receipt_path).unwrap()).unwrap();
    let count = Cell::new(0);
    let start = |cwd: &Path, id: &str| {
        assert_eq!(cwd, work);
        assert_eq!(id, batch);
        assert_eq!(read()["tasks"][0]["state"], "submitting");
        Ok(thread.to_owned())
    };
    let submit = |id: &str, key: &str, body: &str, allowed: &dyn Fn() -> Result<(), String>| {
        allowed()?;
        assert_eq!((id, key), (thread, batch));
        assert!(body.contains("1\t合成聊天样本\n2\t第二行\n"));
        assert_eq!(read()["tasks"][0]["threadId"], thread);
        count.set(count.get() + 1);
        Ok(turn.to_owned())
    };
    advance_with(
        &app,
        &home,
        || Ok(false),
        start,
        submit,
        |_, _, _| unreachable!(),
    )
    .unwrap();
    assert_eq!(read(), state);
    advance_with(
        &app,
        &home,
        || Ok(true),
        start,
        submit,
        |_, _, _| unreachable!(),
    )
    .unwrap();
    assert_eq!(read()["tasks"][0]["state"], "analysing");
    assert_eq!(read()["tasks"][0]["turnId"], turn);
    advance_with(
        &app,
        &home,
        || unreachable!(),
        start,
        submit,
        |t, b, key| {
            assert_eq!((t, b, key), (thread, batch, turn));
            Ok(Some("needs_answer"))
        },
    )
    .unwrap();
    assert_eq!(read()["tasks"][0]["state"], "needs_answer");
    assert_eq!(count.get(), 1);
    advance_with(
        &app,
        &home,
        || unreachable!(),
        start,
        submit,
        |t, b, key| {
            assert_eq!((t, b, key), (thread, batch, turn));
            Ok(Some("replied"))
        },
    )
    .unwrap();
    assert_eq!(read()["tasks"][0]["state"], "replied");

    let mut failed = read();
    failed["tasks"][0]["state"] = "failed".into();
    fs::write(&receipt_path, failed.to_string()).unwrap();
    let old_ready = inbox.join(old).join(READY);
    fs::write(
        &old_ready,
        json!({"version":1,"activation":epoch}).to_string(),
    )
    .unwrap();
    advance_with(
        &app,
        &home,
        || unreachable!(),
        start,
        submit,
        |_, _, _| unreachable!(),
    )
    .unwrap();
    assert_eq!(read()["tasks"][1]["state"], "duplicate");
    assert_eq!(count.get(), 1);
    fs::write(
        &old_ready,
        json!({"version":1,"activation":old}).to_string(),
    )
    .unwrap();

    fs::write(&receipt_path, state.to_string()).unwrap();
    advance_with(
        &app,
        &home,
        || Ok(true),
        start,
        |_, _, _, allowed| {
            allowed()?;
            count.set(count.get() + 1);
            Err("模拟提交响应丢失".into())
        },
        |_, _, _| unreachable!(),
    )
    .unwrap();
    assert_eq!(read()["tasks"][0]["state"], "uncertain");
    advance_with(
        &app,
        &home,
        || unreachable!(),
        start,
        submit,
        |_, _, _| unreachable!(),
    )
    .unwrap();
    assert_eq!(count.get(), 2);
    assert_eq!(read()["tasks"][1]["state"], "received");
}
