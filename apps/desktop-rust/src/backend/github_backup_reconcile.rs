use super::{
    app_directory, backup, is_thread_id, remote_manifest, snapshot_tree, source, tree_blob,
    verify_snapshot_files, Failure, Output, Receipt, Result, Workspace, MAX_MANIFEST, MAX_RECEIPT,
    PENDING, REMOTE, STORAGE,
};
use crate::workspace::read_scoped_bytes;
use cap_fs_ext::DirExt;
use hyper::StatusCode;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{collections::HashSet, path::Path};

const EVIDENCE: Failure = Failure(
    StatusCode::CONFLICT,
    "BACKUP_EVIDENCE_MISSING",
    "此备份回执缺少可核对的提交、仓库关联或本机清单",
);

pub(in crate::backend::github) fn reconcile(
    app: &Path,
    workspace: &Workspace,
    input: &Value,
    active: Option<&str>,
    mut read: impl FnMut(&[&str]) -> Result<Output>,
) -> Result<Value> {
    if !input.as_object().is_some_and(|input| input.len() == 1) {
        return Err(EVIDENCE);
    }
    let id = input["id"]
        .as_str()
        .filter(|id| is_thread_id(id))
        .ok_or(EVIDENCE)?;
    if active == Some(id) {
        return Err(PENDING);
    }
    let dir = app_directory(app)?
        .open_dir_nofollow("project-backups")
        .map_err(|_| STORAGE)?;
    let filename = format!("{id}.receipt.json");
    let bytes = read_scoped_bytes(&dir, &filename, MAX_RECEIPT)
        .map_err(|_| STORAGE)?
        .ok_or(EVIDENCE)?;
    let row = serde_json::from_slice(&bytes).map_err(|_| STORAGE)?;
    let mut receipt = Receipt {
        app_data: app,
        dir,
        filename,
        row,
        previous: Some(bytes),
    };
    let mut shown = backup::receipt(id, &receipt.row, false)?;
    let prefix = shown["prefix"].as_str().ok_or(EVIDENCE)?;
    let (namespace, _) = prefix
        .strip_prefix("workbench-snapshots/")
        .and_then(|path| path.split_once('/'))
        .filter(|(_, run)| *run == id)
        .ok_or(EVIDENCE)?;
    if shown["state"] == "complete" {
        return Ok(shown);
    }
    if shown["state"] != "unknown" {
        return Err(EVIDENCE);
    }

    let repository = shown["repository"].as_str().ok_or(EVIDENCE)?;
    let commit = backup::hash(&shown["commit"]).map_err(|_| EVIDENCE)?;
    let binding = || matching_project(app, workspace, namespace, repository);
    let (project, repository_id) = binding()?;
    if receipt
        .row
        .get("repositoryId")
        .is_some_and(|expected| expected != repository_id)
    {
        return Err(EVIDENCE);
    }
    let head = source::target(&mut read, repository, repository_id)?;
    let current = backup::hash(&head["head"])?;

    let commit_tree = if current == commit {
        head["tree"].clone()
    } else {
        let stored_commit = backup::api(
            &mut read,
            &format!("repos/{repository}/git/commits/{commit}"),
            "{sha,tree:.tree.sha}",
        )?;
        if stored_commit["sha"] != commit {
            return Err(REMOTE);
        }
        stored_commit["tree"].clone()
    };
    let tree = backup::hash(&commit_tree)?;
    if shown.get("tree").is_some_and(|expected| expected != tree) {
        return Err(REMOTE);
    }
    let snapshot = snapshot_tree(&mut read, repository, tree, prefix)?.ok_or(REMOTE)?;
    let approved = if let Some(value) = receipt.row.get("manifestOid") {
        backup::hash(value).map_err(|_| EVIDENCE)?.to_owned()
    } else {
        let local_manifest =
            read_scoped_bytes(&receipt.dir, &format!("{id}.manifest.json"), MAX_MANIFEST)
                .map_err(|_| STORAGE)?
                .ok_or(EVIDENCE)?;
        source::blob_oid(&local_manifest)
    };
    let manifest = remote_manifest(&mut read, repository, &approved)?;
    let entries = manifest_entries(&manifest, &project, id, prefix, &approved)?;
    verify_snapshot_files(&mut read, repository, &snapshot, prefix, &entries)?;

    let reachable = if current == commit {
        true
    } else {
        let ancestry = backup::api(
            &mut read,
            &format!("repos/{repository}/compare/{commit}...{current}?per_page=1"),
            "{status,base:.merge_base_commit.sha}",
        )?;
        match ancestry["status"].as_str() {
            Some("ahead") => ancestry["base"] == commit,
            Some("behind" | "diverged" | "identical") => false,
            _ => return Err(REMOTE),
        }
    };
    if source::target(&mut read, repository, repository_id)? != head
        || binding()? != (project, repository_id)
    {
        return Err(REMOTE);
    }
    if !reachable {
        shown["message"] = "当前分支尚未包含该提交，已保留待核对回执。".into();
        return Ok(shown);
    }
    receipt.row["tree"] = tree.into();
    receipt.row["state"] = "complete".into();
    receipt.row["message"] = "已核对远端分支中的提交、文件对象和备份清单。".into();
    receipt.save()?;
    backup::receipt(id, &receipt.row, false)
}

fn matching_project(
    app: &Path,
    workspace: &Workspace,
    namespace: &str,
    repository: &str,
) -> Result<(String, u64)> {
    let mappings = super::super::mappings(app, workspace)?;
    let mut matches = mappings["mappings"]
        .as_array()
        .ok_or(EVIDENCE)?
        .iter()
        .filter_map(|mapping| {
            let project = mapping["localProjectId"].as_str()?;
            let key = format!("{:x}", Sha256::digest(project.as_bytes()));
            if &key[..24] != namespace || mapping["fullName"] != repository {
                return None;
            }
            Some((
                project,
                super::super::positive_id(&mapping["repositoryId"])?,
            ))
        });
    let (project, repository_id) = matches.next().ok_or(EVIDENCE)?;
    if matches.next().is_some()
        || !mappings["localProjects"]
            .as_array()
            .ok_or(EVIDENCE)?
            .iter()
            .any(|row| row["id"] == project)
    {
        return Err(EVIDENCE);
    }
    Ok((project.into(), repository_id))
}

fn manifest_entries(
    bytes: &[u8],
    project: &str,
    id: &str,
    prefix: &str,
    manifest_oid: &str,
) -> Result<Vec<Value>> {
    let manifest: Value = serde_json::from_slice(bytes).map_err(|_| REMOTE)?;
    if manifest["version"] != 1 || manifest["projectId"] != project || manifest["runId"] != id {
        return Err(REMOTE);
    }
    let files = manifest["files"]
        .as_array()
        .filter(|files| !files.is_empty() && files.len() <= 5000)
        .ok_or(REMOTE)?;
    let mut paths = HashSet::with_capacity(files.len());
    let mut entries = Vec::with_capacity(files.len() + 1);
    for file in files {
        let path = file["path"]
            .as_str()
            .filter(|path| path.len() < 1024 && path.split('/').all(source::safe_name))
            .filter(|path| paths.insert(*path))
            .ok_or(REMOTE)?;
        entries.push(tree_blob(
            format!("{prefix}/files/{path}"),
            backup::hash(&file["gitSha"])?,
        ));
    }
    entries.push(tree_blob(format!("{prefix}/manifest.json"), manifest_oid));
    Ok(entries)
}
