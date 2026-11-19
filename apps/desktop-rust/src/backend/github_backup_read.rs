use super::{
    app_directory, full_name, local_projects, positive_id, read_mappings, Failure, Output, Result,
};
use crate::{conversations::is_thread_id, workspace::read_scoped_bytes};
use cap_fs_ext::DirExt;
use hyper::StatusCode;
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, io::ErrorKind, path::Path};

pub(super) const INVALID: Failure = Failure(
    StatusCode::BAD_REQUEST,
    "BACKUP_REJECTED",
    "请先选择已关联仓库的本地项目",
);
const READ_ERROR: Failure = Failure(
    StatusCode::BAD_GATEWAY,
    "BACKUP_REMOTE_ERROR",
    "GitHub 快照暂不可读取，请核对仓库权限和网络",
);
const RECEIPT_ERROR: Failure = Failure(
    StatusCode::INTERNAL_SERVER_ERROR,
    "GITHUB_STORAGE_ERROR",
    "本机备份回执不可读取，原记录已保留",
);
const MAX_RECEIPT: u64 = 64 * 1024;
const REPOSITORY_METADATA: &str = "{id,fullName:.full_name,branch:.default_branch}";

pub(super) fn receipts(app_data: &Path, active: Option<&str>) -> Result<Value> {
    let root = app_directory(app_data)?;
    let directory = match root.open_dir_nofollow("project-backups") {
        Ok(directory) => directory,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(json!([])),
        Err(_) => return Err(RECEIPT_ERROR),
    };
    let mut names = Vec::new();
    for entry in directory.entries().map_err(|_| RECEIPT_ERROR)? {
        let entry = entry.map_err(|_| RECEIPT_ERROR)?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if name.strip_suffix(".receipt.json").is_some_and(is_thread_id) {
            names.push(name);
        }
    }
    names.sort_unstable();
    let mut rows = Vec::with_capacity(names.len());
    for name in names {
        let id = name.strip_suffix(".receipt.json").ok_or(RECEIPT_ERROR)?;
        let bytes = read_scoped_bytes(&directory, &name, MAX_RECEIPT)
            .map_err(|_| RECEIPT_ERROR)?
            .ok_or(RECEIPT_ERROR)?;
        let row: Value = serde_json::from_slice(&bytes).map_err(|_| RECEIPT_ERROR)?;
        rows.push(receipt(id, &row, active == Some(id))?);
    }
    Ok(json!(rows))
}

pub(super) fn receipt(id: &str, row: &Value, active: bool) -> Result<Value> {
    let repository = full_name(&row["repository"]).ok_or(RECEIPT_ERROR)?;
    let prefix = row["prefix"].as_str().ok_or(RECEIPT_ERROR)?;
    let (project_hash, run) = prefix
        .strip_prefix("workbench-snapshots/")
        .and_then(|path| path.split_once('/'))
        .ok_or(RECEIPT_ERROR)?;
    if row["id"] != id || !hex(project_hash, 24) || !is_thread_id(run) {
        return Err(RECEIPT_ERROR);
    }
    let message = row["message"]
        .as_str()
        .filter(|value| value.len() <= 4096)
        .ok_or(RECEIPT_ERROR)?;
    let state = row["state"].as_str().ok_or(RECEIPT_ERROR)?;
    let (state, message) = match state {
        "uploading" | "unknown" if active => ("uploading", message),
        "uploading" => ("unknown", "上传尚无结束回执，请核对结果。"),
        "restoring" if active => (state, message),
        "restoring" => ("partial", "恢复尚无结束回执，请核对恢复目录。"),
        "complete" | "unknown" | "failed" | "restored" | "partial" => (state, message),
        _ => return Err(RECEIPT_ERROR),
    };
    let mut result =
        json!({"id":id,"repository":repository,"prefix":prefix,"state":state,"message":message});
    for field in ["commit", "tree"] {
        if let Some(value) = row.get(field) {
            let sha = value
                .as_str()
                .filter(|value| hex(value, 40))
                .ok_or(RECEIPT_ERROR)?;
            result[field] = sha.into();
        }
    }
    if let Some(path) = row.get("restoredPath") {
        let path = path
            .as_str()
            .filter(|value| {
                value.len() <= 4096
                    && !value.chars().any(char::is_control)
                    && Path::new(value).is_absolute()
            })
            .ok_or(RECEIPT_ERROR)?;
        result["restoredPath"] = path.into();
    }
    if state == "complete" && (result.get("commit").is_none() || result.get("tree").is_none()) {
        result["state"] = "unknown".into();
        result["message"] = "旧版上传回执缺少提交或快照树，请核对结果。".into();
    }
    if state == "restored"
        && (result.get("commit").is_none() || result.get("restoredPath").is_none())
    {
        result["state"] = "partial".into();
        result["message"] = "旧版恢复回执缺少提交或恢复目录，请核对结果。".into();
    }
    if result["state"] == "restored" && row.get("restoreTarget").is_some() {
        let current = result["restoredPath"].as_str().map(Path::new)
            .zip(serde_json::from_value::<crate::file_identity::Identity>(row["restoreIdentity"].clone()).ok())
            .is_some_and(|(path, identity)| crate::file_identity::matches_directory(path, &identity));
        if !current {
            result["state"] = "partial".into();
            result["message"] = "恢复目录身份已变化，请核对回执。".into();
        }
    }
    Ok(result)
}

pub(super) fn snapshots(
    app_data: &Path,
    workspace: &crate::workspace::Workspace,
    input: &Value,
    mut invoke: impl FnMut(&[&str]) -> Result<Output>,
) -> Result<Value> {
    let project = project_id(input)?;
    let current = || mapped_project(app_data, workspace, project);
    let mapping = current()?;
    let repository = full_name(&mapping["fullName"]).ok_or(INVALID)?;
    let expected = positive_id(&mapping["repositoryId"]).ok_or(INVALID)?;
    let endpoint = format!("repos/{repository}");
    let remote = api(&mut invoke, &endpoint, REPOSITORY_METADATA)?;
    if positive_id(&remote["id"]) != Some(expected)
        || full_name(&remote["fullName"]) != Some(repository)
    {
        return Err(INVALID);
    }
    let branch = remote["branch"]
        .as_str()
        .filter(|value| {
            !value.is_empty() && value.len() <= 1024 && !value.chars().any(char::is_control)
        })
        .ok_or(READ_ERROR)?;
    let branch = utf8_percent_encode(branch, NON_ALPHANUMERIC);
    let head = api(
        &mut invoke,
        &format!("repos/{repository}/commits/{branch}"),
        "{sha,tree:.commit.tree.sha}",
    )?;
    let commit = hash(&head["sha"])?;
    let tree = hash(&head["tree"])?;
    let directory = format!("{:x}", Sha256::digest(project.as_bytes()));
    let namespace = &directory[..24];
    let snapshots = read_namespace(&mut invoke, repository, tree, namespace, commit)?;
    if api(&mut invoke, &endpoint, REPOSITORY_METADATA)? != remote || current()? != mapping {
        return Err(INVALID);
    }
    Ok(json!({"repository":repository,"snapshots":snapshots}))
}

fn read_namespace(
    invoke: &mut impl FnMut(&[&str]) -> Result<Output>,
    repository: &str,
    root: &str,
    namespace: &str,
    commit: &str,
) -> Result<Vec<Value>> {
    let Some(index) = child_tree(invoke, repository, root, "workbench-snapshots")? else {
        return Ok(Vec::new());
    };
    let Some(project) = child_tree(invoke, repository, &index, namespace)? else {
        return Ok(Vec::new());
    };
    let result = api(
        invoke,
        &format!("repos/{repository}/git/trees/{project}?recursive=1"),
        r#"{truncated,tree:[.tree[]|select(.type=="blob" and .mode=="100644" and (.path|endswith("/manifest.json")))|{path,mode,type,sha}]}"#,
    )?;
    let mut seen = HashSet::new();
    let mut found = Vec::new();
    for entry in entries(&result)? {
        let path = entry["path"].as_str().ok_or(READ_ERROR)?;
        let Some(id) = path
            .strip_suffix("/manifest.json")
            .filter(|id| is_thread_id(id))
        else {
            continue;
        };
        if entry["type"] != "blob" || entry["mode"] != "100644" || !seen.insert(id) {
            return Err(READ_ERROR);
        }
        hash(&entry["sha"])?;
        found.push(json!({"id":id,"prefix":format!("workbench-snapshots/{namespace}/{id}"),"commit":commit}));
    }
    Ok(found)
}

pub(super) fn child_tree(
    invoke: &mut impl FnMut(&[&str]) -> Result<Output>,
    repository: &str,
    parent: &str,
    name: &str,
) -> Result<Option<String>> {
    let projection =
        format!(r#"{{truncated,tree:[.tree[]|select(.path=="{name}")|{{path,type,mode,sha}}]}}"#);
    let result = api(
        invoke,
        &format!("repos/{repository}/git/trees/{parent}"),
        &projection,
    )?;
    match entries(&result)? {
        [] => Ok(None),
        [entry]
            if entry["path"] == name && entry["type"] == "tree" && entry["mode"] == "040000" =>
        {
            hash(&entry["sha"]).map(|sha| Some(sha.to_owned()))
        }
        _ => Err(READ_ERROR),
    }
}

fn entries(value: &Value) -> Result<&[Value]> {
    if value["truncated"] != false {
        return Err(READ_ERROR);
    }
    value["tree"]
        .as_array()
        .map(Vec::as_slice)
        .ok_or(READ_ERROR)
}

pub(super) fn api(
    invoke: &mut impl FnMut(&[&str]) -> Result<Output>,
    path: &str,
    projection: &str,
) -> Result<Value> {
    let outcome = invoke(&[
        "api",
        "--hostname",
        "github.com",
        "--method",
        "GET",
        path,
        "--jq",
        projection,
    ])?;
    if !outcome.success {
        return Err(READ_ERROR);
    }
    serde_json::from_slice(&outcome.stdout).map_err(|_| READ_ERROR)
}

pub(super) fn project_id(input: &Value) -> Result<&str> {
    if !input.as_object().is_some_and(|fields| fields.len() == 1) {
        return Err(INVALID);
    }
    input["projectId"].as_str()
        .filter(|id| !id.is_empty() && id.len() <= 4096 && !id.chars().any(char::is_control))
        .ok_or(INVALID)
}

pub(super) fn mapped_project(
    app_data: &Path,
    workspace: &crate::workspace::Workspace,
    project: &str,
) -> Result<Value> {
    if !local_projects(workspace)?
        .iter()
        .any(|row| row["id"] == project)
    {
        return Err(INVALID);
    }
    let (_, mappings) = read_mappings(&app_directory(app_data)?)?;
    mappings
        .into_iter()
        .find(|mapping| mapping["localProjectId"] == project)
        .ok_or(INVALID)
}

pub(super) fn hash(value: &Value) -> Result<&str> {
    value
        .as_str()
        .filter(|value| hex(value, 40))
        .ok_or(READ_ERROR)
}

fn hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[test]
fn github_backup_reads_old_receipts_and_only_the_selected_project_snapshot_tree() {
    use crate::workspace::Workspace;
    use std::fs;

    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let app = root.join("app");
    let projects = root.join("projects");
    fs::create_dir(&app).unwrap();
    fs::create_dir(&projects).unwrap();
    let workspace = Workspace::new(app.clone(), projects);
    let project = workspace
        .create_project(&json!({"name":"备份样本"}))
        .unwrap();
    let id = format!("content:{}", project["project"]["id"].as_str().unwrap());
    fs::write(app.join("github-mappings.json"), json!([{"localProjectId":id,"repositoryId":9,
        "fullName":"sample/archive","url":"https://github.com/sample/archive","updatedAt":"2026-11-18T00:00:00Z"}]).to_string()).unwrap();
    assert_eq!(receipts(&app, None).unwrap(), json!([]));
    let saved = app.join("project-backups");
    fs::create_dir(&saved).unwrap();
    let uuid = uuid::Uuid::new_v4().to_string();
    let project_hash = format!("{:x}", Sha256::digest(id.as_bytes()));
    let namespace = &project_hash[..24];
    let prefix = format!("workbench-snapshots/{namespace}/{uuid}");
    let receipt_path = saved.join(format!("{uuid}.receipt.json"));
    let raw = json!({"id":uuid,"repository":"sample/archive","prefix":prefix,"state":"uploading",
        "message":"正在写入旧快照"})
    .to_string();
    fs::write(&receipt_path, &raw).unwrap();
    assert_eq!(receipts(&app, None).unwrap()[0]["state"], "unknown");
    let mut incomplete: Value = serde_json::from_str(&raw).unwrap();
    incomplete["state"] = "complete".into();
    assert_eq!(receipt(&uuid, &incomplete, false).unwrap()["state"], "unknown");
    incomplete["state"] = "restored".into();
    assert_eq!(receipt(&uuid, &incomplete, false).unwrap()["state"], "partial");
    assert_eq!(fs::read_to_string(receipt_path).unwrap(), raw);

    let commit = "a".repeat(40);
    let root_tree = "b".repeat(40);
    let index = "c".repeat(40);
    let project = "d".repeat(40);
    let root_endpoint = format!("repos/sample/archive/git/trees/{root_tree}");
    let index_endpoint = format!("repos/sample/archive/git/trees/{index}");
    let project_endpoint = format!("repos/sample/archive/git/trees/{project}?recursive=1");
    let tree_entry = |path: &str, sha: &str| json!({"truncated":false,"tree":[{"path":path,"sha":sha,"mode":"040000","type":"tree"}]});
    let output = |value: Value| Output {
        success: true,
        stdout: value.to_string().into_bytes(),
        stderr: Vec::new(),
    };
    let mut calls = 0;
    let result = snapshots(&app, &workspace, &json!({"projectId":id}), |args| {
        assert_eq!(&args[..5], ["api","--hostname","github.com","--method","GET"]);
        calls += 1;
        Ok(output(match args[5] {
            "repos/sample/archive" => json!({"id":9,"fullName":"sample/archive","branch":"main"}),
            "repos/sample/archive/commits/main" => json!({"sha":commit,"tree":root_tree}),
            value if value == root_endpoint => tree_entry("workbench-snapshots", &index),
            value if value == index_endpoint => tree_entry(namespace, &project),
            value if value == project_endpoint => json!({"truncated":false,"tree":[
                {"path":format!("{uuid}/manifest.json"),"sha":"e".repeat(40),"mode":"100644","type":"blob"},
                {"path":"unrelated/older/manifest.json","sha":"f".repeat(40),"mode":"100644","type":"blob"}]}),
            _ => panic!("unexpected GitHub endpoint"),
        }))
    }).unwrap();
    assert_eq!(calls, 6);
    assert_eq!(
        result["snapshots"],
        json!([{"id":uuid,"prefix":prefix,"commit":commit}])
    );
    assert!(entries(&json!({"truncated":true,"tree":[]})).is_err());
}
