use super::optional_json;
use cap_std::fs::Dir;
use serde_json::Value;
use std::path::Path;

pub(super) struct LegacyWorkspace {
    pub(super) revision: u64,
    pub(super) bindings: Vec<Value>,
    pub(super) tasks: Vec<Value>,
}

pub(super) fn read(
    directory: Option<&Dir>,
    root: &Path,
    project: &str,
) -> Result<Option<LegacyWorkspace>, String> {
    let Some(mut store) = optional_json(directory, "workspace.json")? else {
        return Ok(None);
    };
    if store["version"] != 1
        || store["projectId"] != project
        || store["projectRoot"].as_str().map(Path::new) != Some(root)
    {
        return Err("发布记录版本或项目归属不符".into());
    }
    let revision = store["revision"]
        .as_u64()
        .filter(|value| *value <= 9_007_199_254_740_991)
        .ok_or("发布记录版本无效")?;
    let Value::Array(bindings) = store["bindings"].take() else {
        return Err("发布账号记录格式无效".into());
    };
    let Value::Array(tasks) = store["tasks"].take() else {
        return Err("发布任务记录格式无效".into());
    };
    Ok(Some(LegacyWorkspace {
        revision,
        bindings,
        tasks,
    }))
}

#[cfg(all(feature = "desktop", target_os = "macos"))]
pub(in crate::backend) fn status(backend: &super::Backend, project: &str) -> Result<Value, String> {
    use super::{account_safety, bitbrowser, child, feishu::ProjectAnchor};
    use serde_json::json;

    let anchor = ProjectAnchor::open(backend, project).map_err(|(_, message)| message)?;
    let root = anchor.open_directory()?;
    let folder = child(&root, ".publishing")?;
    let saved = read(folder.as_ref(), anchor.path(), project)?.unwrap_or(LegacyWorkspace {
        revision: 0,
        bindings: Vec::new(),
        tasks: Vec::new(),
    });
    let accounts = account_safety::legacy_account_statuses(backend, &saved.bindings)?;
    let connection = bitbrowser::legacy_connection_status(backend, project)?;
    if !anchor.current(backend, project) {
        return Err("原发布工作区已变化，请重新读取".into());
    }

    // The Feishu scheduler runs a different queue and cannot execute these task IDs.
    Ok(
        json!({"version": 1, "projectId": project, "projectRoot": anchor.path(),
        "revision": saved.revision, "bindings": saved.bindings, "tasks": saved.tasks,
        "connection": connection, "accountStates": accounts, "schedulerRunning": false}),
    )
}

#[cfg(test)]
#[test]
fn legacy_publication_preserves_the_original_task_and_receipt() {
    use serde_json::json;

    let workspace = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(workspace.path()).unwrap();
    let directory = Dir::open_ambient_dir(&root, cap_std::ambient_authority()).unwrap();
    assert!(read(Some(&directory), &root, "fixture-project")
        .unwrap()
        .is_none());
    assert!(!root.join("workspace.json").exists());

    let bindings = json!([{"id":"binding","channel":"yixiaoer","accountId":"original"}]);
    let tasks = json!([{
        "id":"original-task", "bindingId":"binding", "status":"unknown", "digest":"a".repeat(64),
        "scheduledAt":"2030-12-01T00:00:00.000Z", "task":{"title":"原图文"},
        "record":{"status":"unknown","submissionReceipt":{"taskId":"original-receipt"}}
    }]);
    let original = json!({"version":1,"projectId":"fixture-project","projectRoot":root,
        "revision":9,"bindings":bindings,"tasks":tasks})
    .to_string();
    directory.write("workspace.json", &original).unwrap();

    let actual = read(Some(&directory), &root, "fixture-project")
        .unwrap()
        .unwrap();
    assert_eq!(actual.revision, 9);
    assert_eq!(json!(actual.bindings), bindings);
    assert_eq!(json!(actual.tasks), tasks);
    assert!(read(Some(&directory), &root, "another-project").is_err());
    assert_eq!(
        directory.read_to_string("workspace.json").unwrap(),
        original
    );
}
