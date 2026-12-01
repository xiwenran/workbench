use super::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;

static LEDGER: Mutex<()> = Mutex::new(());
const NAME: &str = "codex-managed-conversation-collaboration.json";

#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub(super) struct Ledger {
    version: u64,
    pub(super) tasks: Vec<Value>,
    pub(super) messages: Vec<Value>,
    pub(super) questions: Vec<Value>,
    pub(super) previews: Vec<Value>,
    operations: Vec<Value>,
    #[serde(flatten)]
    extra: HashMap<String, Value>,
}

pub(super) fn load<T: for<'de> Deserialize<'de>>(path: &Path) -> Result<Option<T>> {
    match fs::symlink_metadata(path) {
        Ok(info) if !info.is_file() || info.file_type().is_symlink() => {
            return Err(CollaborationError::unavailable("协作账本路径无效"))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(CollaborationError::unavailable(error.to_string())),
        Ok(_) => (),
    }
    let file = crate::file_identity::open_read_only(path)
        .map_err(|error| CollaborationError::unavailable(error.to_string()))?;
    if !file.metadata().is_ok_and(|metadata| metadata.is_file())
        || !crate::file_identity::identify(&file).is_ok_and(|identity| identity.links == 1)
    {
        return Err(CollaborationError::unavailable(
            "协作账本路径不是单一普通文件",
        ));
    }
    serde_json::from_reader(file)
        .map(Some)
        .map_err(|_| CollaborationError::unavailable("协作账本损坏，已保留原文件"))
}

pub(super) fn persist(path: &Path, value: &impl Serialize) -> Result<()> {
    let work = || -> std::result::Result<(), Box<dyn std::error::Error>> {
        let parent = path.parent().ok_or("协作账本目录无效")?;
        let mut temp = tempfile::NamedTempFile::new_in(parent)?;
        serde_json::to_writer(&mut temp, value)?;
        temp.flush()?;
        temp.as_file().sync_all()?;
        temp.persist(path)?;
        Ok(())
    };
    work().map_err(|error| CollaborationError::unavailable(error.to_string()))
}

fn checked(path: &Path) -> Result<Ledger> {
    let state: Ledger = load(path)?.unwrap_or_else(|| Ledger {
        version: 1,
        tasks: vec![],
        messages: vec![],
        questions: vec![],
        previews: vec![],
        operations: vec![],
        extra: HashMap::new(),
    });
    let sets = [
        (&state.tasks, "taskId"),
        (&state.messages, "messageId"),
        (&state.questions, "questionId"),
        (&state.previews, "previewId"),
        (&state.operations, "operationId"),
    ];
    let has_ids = sets.iter().all(|(rows, field)| {
        let mut ids = HashSet::new();
        rows.iter()
            .all(|row| row[*field].as_str().is_some_and(|id| ids.insert(id)))
    });
    let transfer = |value: &Value| {
        value["operationId"].is_string()
            && matches!(
                value["state"].as_str(),
                Some("starting" | "unknown" | "completed" | "failed")
            )
    };
    if state.version != 1
        || !has_ids
        || state.tasks.iter().any(|task| {
            task["kind"] != "independent"
                || !task["revision"].is_u64()
                || !task["contract"].is_object()
                || !task["contractHash"].is_string()
                || task
                    .get("history")
                    .is_some_and(|history| !history.is_array())
                || task.get("handoff").is_some_and(|entry| !transfer(entry))
        })
        || state.messages.iter().any(|row| !row["body"].is_string())
        || state.questions.iter().any(|row| !row["origin"].is_object())
        || state
            .operations
            .iter()
            .any(|row| !row["payloadHash"].is_string())
        || state.previews.iter().any(|row| {
            !row["contract"].is_object()
                || row.get("transfer").is_some_and(|entry| !transfer(entry))
                || match row.get("action").and_then(Value::as_str) {
                    None => row.get("action").is_some(),
                    Some("create") => false,
                    Some("executor-handoff" | "controller-handoff") => {
                        let handoff = &row["handoff"];
                        ["sourceThreadId", "sourceTurnId", "stateHash", "nativeHash"]
                            .iter()
                            .any(|key| !handoff[*key].is_string())
                            || !handoff["unresolvedOperations"].is_array()
                            || handoff["files"].as_array().is_none_or(|files| {
                                files.iter().any(|file| {
                                    !file["path"].is_string()
                                        || file
                                            .get("sha256")
                                            .is_none_or(|hash| !hash.is_null() && !hash.is_string())
                                })
                            })
                    }
                    _ => true,
                }
        })
    {
        return Err(CollaborationError::unavailable(
            "协作账本损坏，拒绝覆盖原文件",
        ));
    }
    Ok(state)
}

pub(super) fn read(engine: &Engine) -> Result<Ledger> {
    let _lock = guard(&LEDGER)?;
    checked(&engine.app_data.join(NAME))
}

pub(super) fn update<T>(engine: &Engine, edit: impl FnOnce(&mut Ledger) -> Result<T>) -> Result<T> {
    let _lock = guard(&LEDGER)?;
    let path = engine.app_data.join(NAME);
    let mut state = checked(&path)?;
    let previous = state.clone();
    let result = edit(&mut state)?;
    if state != previous {
        persist(&path, &state)?;
    }
    Ok(result)
}

pub(super) fn hash_bytes(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub(super) fn hash(value: &Value) -> String {
    fn append(result: &mut String, value: &Value) {
        match value {
            Value::Object(object) => {
                let mut entries: Vec<_> = object.iter().collect();
                entries.sort_by(|(a, _), (b, _)| {
                    let index = |key: &str| {
                        key.parse::<u32>()
                            .ok()
                            .filter(|&n| n != u32::MAX && n.to_string() == key)
                    };
                    match (index(a), index(b)) {
                        (Some(a), Some(b)) => a.cmp(&b),
                        (Some(_), None) => std::cmp::Ordering::Less,
                        (None, Some(_)) => std::cmp::Ordering::Greater,
                        (None, None) => a
                            .to_lowercase()
                            .cmp(&b.to_lowercase())
                            .then_with(|| b.cmp(a)),
                    }
                });
                result.push('{');
                for (index, (key, inner)) in entries.into_iter().enumerate() {
                    if index > 0 {
                        result.push(',');
                    }
                    result.push_str(&json!(key).to_string());
                    result.push(':');
                    append(result, inner);
                }
                result.push('}');
            }
            Value::Array(list) => {
                result.push('[');
                for (index, inner) in list.iter().enumerate() {
                    if index > 0 {
                        result.push(',');
                    }
                    append(result, inner);
                }
                result.push(']');
            }
            _ => result.push_str(&value.to_string()),
        }
    }
    match value.as_str() {
        Some(text) => hash_bytes(text.as_bytes()),
        None => {
            let mut output = String::new();
            append(&mut output, value);
            hash_bytes(output.as_bytes())
        }
    }
}

pub(super) fn belongs(task: &Value, thread: &str) -> bool {
    task["controllerThreadId"] == thread || task["executorThreadId"] == thread
}

pub(super) fn task<'a>(state: &'a Ledger, thread: &str, id: &str) -> Result<&'a Value> {
    state
        .tasks
        .iter()
        .find(|row| row["taskId"] == id && belongs(row, thread))
        .ok_or_else(|| CollaborationError::forbidden("协作任务不属于当前会话"))
}

pub(super) fn task_mut<'a>(state: &'a mut Ledger, thread: &str, id: &str) -> Result<&'a mut Value> {
    state
        .tasks
        .iter_mut()
        .find(|row| row["taskId"] == id && belongs(row, thread))
        .ok_or_else(|| CollaborationError::forbidden("协作任务不属于当前会话"))
}

pub(super) fn changed(task: &mut Value) {
    task["revision"] = task["revision"]
        .as_u64()
        .unwrap_or_default()
        .saturating_add(1)
        .into();
    task["updatedAt"] = now().into();
}

pub(super) fn previous(
    state: &Ledger,
    thread: &str,
    operation: &str,
    payload: &Value,
) -> Result<Option<String>> {
    let Some(row) = state
        .operations
        .iter()
        .find(|row| row["operationId"] == operation)
    else {
        return Ok(None);
    };
    if row["payloadHash"] != hash(&json!({"threadId":thread,"payload":payload})) {
        return Err(CollaborationError::conflict("同一操作标识已绑定其它内容"));
    }
    if row["state"] != "succeeded" {
        return Err(CollaborationError::conflict(
            "上次操作结果待核实，不会重复执行",
        ));
    }
    Ok(row["entityId"].as_str().map(str::to_owned))
}

pub(super) fn begin(
    state: &mut Ledger,
    thread: &str,
    operation: &str,
    payload: &Value,
    entity: &str,
    finished: bool,
) {
    state.operations.push(json!({"operationId":operation,"payloadHash":hash(&json!({"threadId":thread,"payload":payload})),"entityId":entity,"state":if finished {"succeeded"} else {"pending"}}));
}

pub(super) fn finish(state: &mut Ledger, operation: &str, error: Option<&str>) -> Result<()> {
    let row = state
        .operations
        .iter_mut()
        .find(|row| row["operationId"] == operation)
        .ok_or_else(|| CollaborationError::unavailable("协作操作账本缺少回执"))?;
    row["state"] = if error.is_some() {
        "unknown"
    } else {
        "succeeded"
    }
    .into();
    if let Some(error) = error {
        row["error"] = error.into();
    } else if let Some(fields) = row.as_object_mut() {
        fields.remove("error");
    }
    Ok(())
}

pub(super) fn recover_operation(state: &mut Ledger, operation: &str, entity: &str) -> Result<()> {
    if state.operations.iter().any(|row| {
        row["operationId"] == operation
            && row["entityId"] == entity
            && matches!(row["state"].as_str(), Some("pending" | "unknown"))
    }) {
        finish(state, operation, None)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_one_round_trip_preserves_unknown_rows_and_rejects_duplicate_identity() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(NAME);
        let preview = json!({"previewId":"existing","action":"create","contract":{},"unknownField":{"preserved":true}});
        let bytes = json!({"version":1,"tasks":[],"messages":[],"questions":[],"previews":[preview],"operations":[],"otherField":42});
        persist(&path, &bytes).unwrap();
        let loaded = checked(&path).unwrap();
        assert_eq!(serde_json::to_value(&loaded).unwrap(), bytes);
        let mut invalid = bytes;
        invalid["previews"] = json!([preview, preview]);
        persist(&path, &invalid).unwrap();
        assert_eq!(checked(&path).err().unwrap().status, 503);
        assert_eq!(load::<Value>(&path).unwrap().unwrap(), invalid);
    }

    #[test]
    fn receipt_is_bound_to_request_and_thread_and_unknown_does_not_retry() {
        let directory = tempfile::tempdir().unwrap();
        let mut ledger = checked(&directory.path().join(NAME)).unwrap();
        let request = json!({"action":"stop","taskId":"scoped-task","input":{"operationId":"scoped-operation","expectedRevision":4}});
        begin(
            &mut ledger,
            "first-thread",
            "scoped-operation",
            &request,
            "scoped-task",
            false,
        );
        assert_eq!(
            previous(&ledger, "first-thread", "scoped-operation", &request)
                .unwrap_err()
                .status,
            409
        );
        finish(&mut ledger, "scoped-operation", None).unwrap();
        assert_eq!(
            previous(&ledger, "first-thread", "scoped-operation", &request)
                .unwrap()
                .as_deref(),
            Some("scoped-task")
        );
        assert_eq!(
            previous(&ledger, "other-thread", "scoped-operation", &request)
                .unwrap_err()
                .status,
            409
        );
    }
}
