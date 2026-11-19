use super::{
    app_directory, backup, backup_preview as source, run, run_backup, Backend, Failure, Output,
    Result, STORAGE,
};
#[path = "github_backup_reconcile.rs"]
mod reconciliation;
#[path = "github_backup_restore.rs"]
pub(super) mod restoration;
use crate::{
    conversations::is_thread_id,
    file_identity::identify,
    workspace::{write_record_checked_with_limit, Workspace},
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use cap_fs_ext::DirExt;
use cap_std::fs::Dir;
use hyper::StatusCode;
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
pub(super) use reconciliation::reconcile;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    io,
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};

const PREVIEW_TTL: Duration = Duration::from_secs(30 * 60);
const MAX_PREVIEWS: usize = 4;
const MAX_RECEIPT: u64 = 64 * 1024;
pub(super) const READBACK_LIMIT: u64 = 12 * 1024 * 1024;
const PENDING: Failure = Failure(
    StatusCode::CONFLICT,
    "BACKUP_BUSY",
    "已有备份正在进行，请查看回执",
);
const STALE: Failure = Failure(
    StatusCode::CONFLICT,
    "BACKUP_PREVIEW_STALE",
    "请重新预览并确认完整文件清单",
);
const REMOTE: Failure = Failure(
    StatusCode::BAD_GATEWAY,
    "BACKUP_REMOTE_ERROR",
    "GitHub 操作或远端核对未通过，请查看回执",
);

#[derive(Default)]
pub(super) struct Approvals {
    pending: HashMap<String, (Instant, source::Plan)>,
    pub(super) active: Option<String>,
    pub(super) restores: restoration::Pending,
}

impl Approvals {
    pub(super) fn remember(&mut self, plan: source::Plan) -> Result<()> {
        self.pending.retain(|_, (time, saved)| {
            time.elapsed() <= PREVIEW_TTL
                && saved.response["projectId"] != plan.response["projectId"]
        });
        if !plan.response["blocked"]
            .as_array()
            .is_some_and(Vec::is_empty)
            || !plan.response["files"]
                .as_array()
                .is_some_and(|files| !files.is_empty())
        {
            return Ok(());
        }
        if self.pending.len() >= MAX_PREVIEWS {
            if let Some(oldest) = self
                .pending
                .iter()
                .min_by_key(|(_, (time, _))| *time)
                .map(|(id, _)| id.clone())
            {
                self.pending.remove(&oldest);
            }
        }
        let id = plan.response["id"]
            .as_str()
            .filter(|id| is_thread_id(id))
            .ok_or(STALE)?;
        self.pending.insert(id.into(), (Instant::now(), plan));
        Ok(())
    }

    fn checked(&self, id: &str, confirmation: &str) -> Result<&source::Plan> {
        if self.active.is_some() {
            return Err(PENDING);
        }
        if !is_thread_id(id) || confirmation.len() > 256 {
            return Err(STALE);
        }
        let (time, plan) = self.pending.get(id).ok_or(STALE)?;
        let repository = plan.response["repository"].as_str().ok_or(STALE)?;
        let digest = plan.response["digest"].as_str().ok_or(STALE)?;
        if time.elapsed() > PREVIEW_TTL || confirmation != format!("{repository}:{digest}") {
            return Err(STALE);
        }
        Ok(plan)
    }

    pub(super) fn describe(&self, id: &str, confirmation: &str) -> Result<String> {
        let plan = self.checked(id, confirmation)?;
        let preview = &plan.response;
        let repository = preview["repository"].as_str().ok_or(STALE)?;
        let branch = preview["branch"].as_str().ok_or(STALE)?;
        let count = preview["files"].as_array().ok_or(STALE)?.len();
        let bytes = preview["totalBytes"].as_u64().ok_or(STALE)?;
        let visibility = match preview["visibility"].as_str() {
            Some("public") => "公开仓库。上传后文件将公开可见。",
            Some("private") => "私有仓库。",
            Some("internal") => "组织内部仓库。",
            _ => return Err(STALE),
        };
        Ok(format!("将 {count} 个已预览文件（{bytes} 字节）备份到 {repository} 的 {branch} 分支。\n{visibility}"))
    }

    fn claim(&mut self, id: &str, confirmation: &str) -> Result<source::Plan> {
        self.checked(id, confirmation)?;
        let (_, plan) = self.pending.remove(id).ok_or(STALE)?;
        self.active = Some(id.into());
        Ok(plan)
    }
}

pub(super) async fn start(
    backend: Arc<Backend>,
    id: String,
    confirmation: String,
) -> Result<Value> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    tokio::task::spawn_blocking(move || {
        let plan = match backend
            .github
            .lock()
            .map_err(|_| STORAGE)
            .and_then(|mut state| state.backup.claim(&id, &confirmation))
        {
            Ok(plan) => plan,
            Err(error) => {
                let _ = tx.send(Err(error));
                return;
            }
        };
        let job = Active {
            backend: &backend,
            id: &id,
        };
        let app = &backend.engine.app_data;
        let mut receipt = match Receipt::create(app, &plan) {
            Ok(receipt) => receipt,
            Err(error) => {
                let _ = tx.send(Err(error));
                return;
            }
        };
        let _ = tx.send(Ok(receipt.row.clone()));
        finish(
            &mut receipt,
            app,
            &backend.workspace,
            &plan,
            |args| {
                if args[5].contains("/git/blobs/") || args[5].ends_with("?recursive=1") {
                    run_backup(app, args, None, READBACK_LIMIT)
                } else {
                    run(app, args)
                }
            },
            |method, endpoint, input| {
                let args = [
                    "api",
                    "--hostname",
                    "github.com",
                    "--method",
                    method,
                    endpoint,
                    "--input",
                    "-",
                    "--jq",
                    "{sha,object}",
                ];
                let output = run_backup(app, &args, Some(input), 512 * 1024)?;
                if !output.success {
                    return Err(REMOTE);
                }
                serde_json::from_slice(&output.stdout).map_err(|_| REMOTE)
            },
        );
        drop(job);
    });
    rx.await.map_err(|_| STORAGE)?
}

struct Active<'a> {
    backend: &'a Backend,
    id: &'a str,
}

impl Drop for Active<'_> {
    fn drop(&mut self) {
        if let Ok(mut state) = self.backend.github.lock() {
            if state.backup.active.as_deref() == Some(self.id) {
                state.backup.active = None;
            }
        }
    }
}

struct Receipt<'a> {
    app_data: &'a Path,
    dir: Dir,
    filename: String,
    row: Value,
    previous: Option<Vec<u8>>,
}

impl<'a> Receipt<'a> {
    fn create(app_data: &'a Path, plan: &source::Plan) -> Result<Self> {
        let id = plan.response["id"]
            .as_str()
            .filter(|id| is_thread_id(id))
            .ok_or(STALE)?;
        let row = json!({"id":id,"repository":plan.response["repository"],"prefix":plan.response["prefix"],
            "repositoryId":plan.response["repositoryId"],"state":"uploading","message":"正在复核并冻结已确认的文件清单。"});
        Self::new(app_data, id, row)
    }

    fn new(app_data: &'a Path, id: &str, row: Value) -> Result<Self> {
        let root = app_directory(app_data)?;
        match root.create_dir("project-backups") {
            Ok(()) => (),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
            Err(_) => return Err(STORAGE),
        }
        let dir = root
            .open_dir_nofollow("project-backups")
            .map_err(|_| STORAGE)?;
        let mut receipt = Self {
            app_data,
            dir,
            filename: format!("{id}.receipt.json"),
            row,
            previous: None,
        };
        receipt.save()?;
        Ok(receipt)
    }

    fn save(&mut self) -> Result<()> {
        let bytes = serde_json::to_vec(&self.row).map_err(|_| STORAGE)?;
        let expected = identify(&self.dir.try_clone().map_err(|_| STORAGE)?.into_std_file())
            .map_err(|_| STORAGE)?;
        write_record_checked_with_limit(
            &self.dir,
            &self.filename,
            &bytes,
            self.previous.as_deref(),
            MAX_RECEIPT,
            || {
                let open = app_directory(self.app_data)
                    .map_err(|_| io::Error::other("backup profile changed"))?
                    .open_dir_nofollow("project-backups")?;
                let current = identify(&open.into_std_file())?;
                if (current.device, current.inode) != (expected.device, expected.inode) {
                    return Err(io::Error::other("backup receipts directory changed"));
                }
                Ok(())
            },
        )
        .map_err(|_| STORAGE)?;
        self.previous = Some(bytes);
        Ok(())
    }
}

fn finish(
    receipt: &mut Receipt<'_>,
    app: &Path,
    workspace: &Workspace,
    plan: &source::Plan,
    mut read: impl FnMut(&[&str]) -> Result<Output>,
    mut write: impl FnMut(&str, &str, &Value) -> Result<Value>,
) {
    match upload(receipt, app, workspace, plan, &mut read, &mut write) {
        Ok(()) => {
            receipt.row["state"] = "complete".into();
            receipt.row["message"] = "已核对远端提交、文件对象和清单。".into();
        }
        Err(Failure(_, _, message)) => {
            let state = if receipt.row.get("commit").is_some() {
                "unknown"
            } else {
                "failed"
            };
            receipt.row["state"] = state.into();
            receipt.row["message"] = message.into();
        }
    }
    if receipt.save().is_err() {
        eprintln!("工作台 GitHub 备份回执更新失败，原回执保留");
    }
}

fn upload(
    receipt: &mut Receipt<'_>,
    app: &Path,
    workspace: &Workspace,
    plan: &source::Plan,
    read: &mut impl FnMut(&[&str]) -> Result<Output>,
    write: &mut impl FnMut(&str, &str, &Value) -> Result<Value>,
) -> Result<()> {
    let mut frozen = source::freeze(app, workspace, plan, &mut *read)?;
    let preview = &plan.response;
    let repository = super::full_name(&preview["repository"]).ok_or(STALE)?;
    let prefix = preview["prefix"].as_str().ok_or(STALE)?;
    let head = backup::hash(&preview["head"])?;
    let branch = preview["branch"].as_str().ok_or(STALE)?;
    let branch = utf8_percent_encode(branch, NON_ALPHANUMERIC);
    if snapshot_tree(read, repository, &plan.tree, prefix)?.is_some() {
        return Err(STALE);
    }
    source::verify_target(app, workspace, plan, head, &plan.tree, &mut *read)?;
    frozen.rewind()?;
    let mut known = plan.known.clone();
    let mut entries = Vec::with_capacity(frozen.files.len() + 1);
    for index in 0..frozen.files.len() {
        let bytes = frozen.next(index)?;
        let file = &frozen.files[index];
        let oid = backup::hash(&file["gitSha"])?;
        if known.insert(oid.into()) {
            create_blob(write, repository, &bytes, oid)?;
        }
        entries.push(tree_blob(
            format!("{prefix}/files/{}", file["path"].as_str().ok_or(STALE)?),
            oid,
        ));
    }
    let manifest = json!({"version":1,"projectId":preview["projectId"],"projectName":preview["projectName"],
        "runId":preview["id"],"files":frozen.files,"totalBytes":preview["totalBytes"]});
    let body = serde_json::to_vec(&manifest).map_err(|_| STORAGE)?;
    let manifest_oid = source::blob_oid(&body);
    create_blob(write, repository, &body, &manifest_oid)?;
    entries.push(tree_blob(format!("{prefix}/manifest.json"), &manifest_oid));

    let tree = write(
        "POST",
        &format!("repos/{repository}/git/trees"),
        &json!({"base_tree":plan.tree,"tree":entries}),
    )?;
    let tree = backup::hash(&tree["sha"])?;
    let commit = write(
        "POST",
        &format!("repos/{repository}/git/commits"),
        &json!({"message":format!("Project snapshot {}", preview["id"].as_str().ok_or(STALE)?),"tree":tree,"parents":[head]}),
    )?;
    let commit = backup::hash(&commit["sha"])?;
    receipt.row["commit"] = commit.into();
    receipt.row["tree"] = tree.into();
    receipt.row["manifestOid"] = manifest_oid.clone().into();
    receipt.row["state"] = "unknown".into();
    receipt.row["message"] = "正在核对远端分支与快照。".into();
    receipt.save()?;

    source::verify_target(app, workspace, plan, head, &plan.tree, &mut *read)?;
    let updated = write(
        "PATCH",
        &format!("repos/{repository}/git/refs/heads/{branch}"),
        &json!({"sha":commit,"force":false}),
    )?;
    if updated["object"]["sha"] != commit {
        return Err(REMOTE);
    }
    source::verify_target(app, workspace, plan, commit, tree, &mut *read)?;
    verify_snapshot(
        read,
        repository,
        tree,
        prefix,
        &entries,
        &body,
        &manifest_oid,
    )
}

fn tree_blob(path: String, oid: &str) -> Value {
    json!({"path":path,"mode":"100644","type":"blob","sha":oid})
}

fn create_blob(
    write: &mut impl FnMut(&str, &str, &Value) -> Result<Value>,
    repository: &str,
    bytes: &[u8],
    oid: &str,
) -> Result<()> {
    let body = json!({"content":STANDARD.encode(bytes),"encoding":"base64"});
    let result = write("POST", &format!("repos/{repository}/git/blobs"), &body)?;
    if result["sha"] != oid {
        return Err(REMOTE);
    }
    Ok(())
}

fn snapshot_tree(
    read: &mut impl FnMut(&[&str]) -> Result<Output>,
    repository: &str,
    tree: &str,
    prefix: &str,
) -> Result<Option<String>> {
    let (namespace, id) = prefix
        .strip_prefix("workbench-snapshots/")
        .and_then(|path| path.split_once('/'))
        .ok_or(STALE)?;
    let Some(directory) = backup::child_tree(read, repository, tree, "workbench-snapshots")? else {
        return Ok(None);
    };
    let Some(directory) = backup::child_tree(read, repository, &directory, namespace)? else {
        return Ok(None);
    };
    backup::child_tree(read, repository, &directory, id)
}

fn verify_snapshot(
    read: &mut impl FnMut(&[&str]) -> Result<Output>,
    repository: &str,
    tree: &str,
    prefix: &str,
    expected: &[Value],
    manifest: &[u8],
    manifest_oid: &str,
) -> Result<()> {
    let snapshot = snapshot_tree(read, repository, tree, prefix)?.ok_or(REMOTE)?;
    verify_snapshot_files(read, repository, &snapshot, prefix, expected)?;
    if remote_manifest(read, repository, manifest_oid)? != manifest {
        return Err(REMOTE);
    }
    Ok(())
}

fn verify_snapshot_files(
    read: &mut impl FnMut(&[&str]) -> Result<Output>,
    repository: &str,
    snapshot: &str,
    prefix: &str,
    expected: &[Value],
) -> Result<()> {
    let result = backup::api(
        read,
        &format!("repos/{repository}/git/trees/{snapshot}?recursive=1"),
        r#"{truncated,tree:[.tree[]|select(.type!="tree")|{path,mode,type,sha}]}"#,
    )?;
    let entries = result["tree"].as_array().ok_or(REMOTE)?;
    if result["truncated"] != false || entries.len() != expected.len() {
        return Err(REMOTE);
    }
    let mut expected: HashMap<_, _> = expected
        .iter()
        .map(|entry| {
            let name = entry["path"]
                .as_str()
                .and_then(|name| name.strip_prefix(prefix))
                .and_then(|name| name.strip_prefix('/'))
                .ok_or(REMOTE)?;
            Ok((name, backup::hash(&entry["sha"])?))
        })
        .collect::<Result<_>>()?;
    let mut seen = HashSet::new();
    for entry in entries {
        let path = entry["path"].as_str().ok_or(REMOTE)?;
        if !seen.insert(path)
            || entry["mode"] != "100644"
            || entry["type"] != "blob"
            || expected.remove(path) != Some(backup::hash(&entry["sha"])?)
        {
            return Err(REMOTE);
        }
    }
    Ok(())
}

fn remote_manifest(
    read: &mut impl FnMut(&[&str]) -> Result<Output>,
    repository: &str,
    manifest_oid: &str,
) -> Result<Vec<u8>> {
    let blob = backup::api(
        read,
        &format!("repos/{repository}/git/blobs/{manifest_oid}"),
        "{sha,size,content,encoding}",
    )?;
    checked_manifest(&blob, manifest_oid)
}

const MAX_MANIFEST: u64 = 8 * 1024 * 1024;

fn checked_manifest(blob: &Value, oid: &str) -> Result<Vec<u8>> {
    checked_blob(blob, oid, MAX_MANIFEST)
}

fn checked_blob(blob: &Value, oid: &str, limit: u64) -> Result<Vec<u8>> {
    let size = blob["size"]
        .as_u64()
        .filter(|size| *size <= limit)
        .ok_or(REMOTE)?;
    if blob["encoding"] != "base64" || blob["sha"] != oid {
        return Err(REMOTE);
    }
    let data: String = blob["content"].as_str().ok_or(REMOTE)?.lines().collect();
    let bytes = STANDARD.decode(data).map_err(|_| REMOTE)?;
    if bytes.len() as u64 != size || source::blob_oid(&bytes) != oid {
        return Err(REMOTE);
    }
    Ok(bytes)
}

#[test]
fn github_backup_upload_binds_preview_and_preserves_unknown_if_ref_reply_is_lost() {
    use crate::workspace::Workspace;
    use std::{
        cell::{Cell, RefCell},
        fs,
    };
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let app = root.join("app");
    let projects = root.join("projects");
    fs::create_dir(&app).unwrap();
    fs::create_dir(&projects).unwrap();
    let workspace = Workspace::new(app.clone(), projects);
    let created = workspace
        .create_project(&json!({"name":"备份确认样本"}))
        .unwrap();
    let row = &created["project"];
    let id = format!("content:{}", row["id"].as_str().unwrap());
    let file = Path::new(row["path"].as_str().unwrap()).join("note.txt");
    fs::write(&file, b"hello\n").unwrap();
    fs::write(app.join("github-mappings.json"),json!([{"localProjectId":id,"repositoryId":9,
        "fullName":"sample/archive","url":"https://github.com/sample/archive","updatedAt":"2026-11-18T00:00:00Z"}]).to_string()).unwrap();

    let old_head = "a".repeat(40);
    let old_tree = "b".repeat(40);
    let new_head = "c".repeat(40);
    let new_tree = "d".repeat(40);
    let root_index = "e".repeat(40);
    let namespace = "f".repeat(40);
    let snapshot = "1".repeat(40);
    let head_updated = Cell::new(false);
    let branch_advanced = Cell::new(false);
    let branch_contains_snapshot = Cell::new(false);
    let next_head = "2".repeat(40);
    let objects = RefCell::new(HashMap::<String, String>::new());
    let entries = RefCell::new(Vec::<Value>::new());
    let seen_prefix = RefCell::new(String::new());
    let writes = Cell::new(0);
    let refs = Cell::new(0);
    let lose_ref_response = Cell::new(false);
    let tree_entry = |name: &str, sha: &str| json!({"truncated":false,"tree":[{"path":name,"mode":"040000","type":"tree","sha":sha}]});
    let read = |args: &[&str]| {
        assert_eq!(
            &args[..5],
            ["api", "--hostname", "github.com", "--method", "GET"]
        );
        let tree_endpoint = |tree: &str| format!("repos/sample/archive/git/trees/{tree}");
        let value = match args[5] {
            "repos/sample/archive" => {
                json!({"id":9,"repository":"sample/archive","url":"https://github.com/sample/archive",
                "visibility":"private","branch":"main","push":true,"archived":false})
            }
            "repos/sample/archive/commits/main" if branch_advanced.get() => {
                json!({"head":next_head,"tree":new_tree})
            }
            "repos/sample/archive/commits/main" if head_updated.get() => {
                json!({"head":new_head,"tree":new_tree})
            }
            "repos/sample/archive/commits/main" => json!({"head":old_head,"tree":old_tree}),
            url if url == format!("repos/sample/archive/git/commits/{new_head}") => {
                json!({"sha":new_head,"tree":new_tree})
            }
            url if url
                == format!("repos/sample/archive/compare/{new_head}...{next_head}?per_page=1") =>
            {
                if branch_contains_snapshot.get() {
                    json!({"status":"ahead","base":new_head})
                } else {
                    json!({"status":"diverged","base":old_head})
                }
            }
            url if url == format!("{}?recursive=1", tree_endpoint(&old_tree)) => {
                json!({"truncated":false,"blobs":[]})
            }
            url if url == tree_endpoint(&old_tree) => json!({"truncated":false,"tree":[]}),
            url if url == tree_endpoint(&new_tree) => {
                tree_entry("workbench-snapshots", &root_index)
            }
            url if url == tree_endpoint(&root_index) => {
                tree_entry(seen_prefix.borrow().split('/').nth(1).unwrap(), &namespace)
            }
            url if url == tree_endpoint(&namespace) => {
                tree_entry(seen_prefix.borrow().split('/').nth(2).unwrap(), &snapshot)
            }
            url if url == format!("{}?recursive=1", tree_endpoint(&snapshot)) => {
                json!({"truncated":false,"tree":*entries.borrow()})
            }
            url if url.starts_with("repos/sample/archive/git/blobs/") => {
                let oid = url.rsplit('/').next().unwrap();
                let content = &objects.borrow()[oid];
                json!({"sha":oid,"size":STANDARD.decode(content).unwrap().len(),"encoding":"base64","content":content})
            }
            _ => panic!("unexpected GitHub read"),
        };
        Ok(Output {
            success: true,
            stdout: value.to_string().into_bytes(),
            stderr: Vec::new(),
        })
    };
    let write = |method: &str, path: &str, body: &Value| {
        writes.set(writes.get() + 1);
        Ok(match (method, path) {
            ("POST", "repos/sample/archive/git/blobs") => {
                let content = body["content"].as_str().unwrap();
                let oid = source::blob_oid(&STANDARD.decode(content).unwrap());
                objects.borrow_mut().insert(oid.clone(), content.into());
                json!({"sha":oid})
            }
            ("POST", "repos/sample/archive/git/trees") => {
                assert_eq!(body["base_tree"], old_tree);
                let prefix = seen_prefix.borrow();
                *entries.borrow_mut() = body["tree"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .cloned()
                    .map(|mut row| {
                        let relative = row["path"]
                            .as_str()
                            .unwrap()
                            .strip_prefix(&format!("{prefix}/"))
                            .unwrap()
                            .to_owned();
                        row["path"] = relative.into();
                        row
                    })
                    .collect();
                json!({"sha":new_tree})
            }
            ("POST", "repos/sample/archive/git/commits") => {
                assert_eq!(body["parents"], json!([old_head]));
                json!({"sha":new_head})
            }
            ("PATCH", "repos/sample/archive/git/refs/heads/main") => {
                assert_eq!(body, &json!({"sha":new_head,"force":false}));
                refs.set(refs.get() + 1);
                head_updated.set(true);
                if lose_ref_response.get() {
                    return Err(REMOTE);
                }
                json!({"object":{"sha":new_head}})
            }
            _ => panic!("unexpected GitHub write"),
        })
    };
    let request = json!({"projectId":id});
    let make_plan = || source::preview(&app, &workspace, &request, read).unwrap();
    let mut approvals = Approvals::default();
    let plan = make_plan();
    let key = plan.response["id"].as_str().unwrap().to_owned();
    let confirmation = format!(
        "sample/archive:{}",
        plan.response["digest"].as_str().unwrap()
    );
    approvals.remember(plan).unwrap();
    assert_eq!(
        approvals.claim(&key, "invalid").err().unwrap().1,
        "BACKUP_PREVIEW_STALE"
    );
    let current = approvals.claim(&key, &confirmation).unwrap();
    assert_eq!(
        approvals.claim(&key, &confirmation).err().unwrap().1,
        "BACKUP_BUSY"
    );
    approvals.active = None;
    assert_eq!(
        approvals.claim(&key, &confirmation).err().unwrap().1,
        "BACKUP_PREVIEW_STALE"
    );
    let mut stale = Receipt::create(&app, &current).unwrap();
    fs::write(&file, b"changed\n").unwrap();
    finish(&mut stale, &app, &workspace, &current, read, write);
    assert_eq!(stale.row["state"], "failed");
    assert_eq!(writes.get(), 0);
    assert!(Receipt::create(&app, &current).is_err());

    for lost in [false, true] {
        head_updated.set(false);
        lose_ref_response.set(lost);
        let plan = make_plan();
        *seen_prefix.borrow_mut() = plan.response["prefix"].as_str().unwrap().into();
        let mut receipt = Receipt::create(&app, &plan).unwrap();
        finish(&mut receipt, &app, &workspace, &plan, read, write);
        let expected = if lost { "unknown" } else { "complete" };
        assert_eq!(receipt.row["state"], expected, "{}", receipt.row["message"]);
        assert_eq!(receipt.row["commit"], new_head);
        assert_eq!(receipt.row["tree"], new_tree);
        let rows = backup::receipts(&app, None).unwrap();
        assert!(rows
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["id"] == plan.response["id"] && row["state"] == expected));
        if lost {
            let id = plan.response["id"].as_str().unwrap();
            let query = json!({"id":id});
            assert_eq!(
                reconcile(&app, &workspace, &query, Some(id), read)
                    .unwrap_err()
                    .1,
                "BACKUP_BUSY"
            );
            branch_advanced.set(true);
            let before = writes.get();
            let missing = reconcile(&app, &workspace, &query, None, read).unwrap();
            assert_eq!(missing["state"], "unknown");
            let manifest_oid = receipt.row["manifestOid"].as_str().unwrap();
            let legacy_manifest = STANDARD.decode(&objects.borrow()[manifest_oid]).unwrap();
            let folder = app.join("project-backups");
            fs::write(folder.join(format!("{id}.manifest.json")), &legacy_manifest).unwrap();
            let filename = folder.join(format!("{id}.receipt.json"));
            let mut legacy: Value = serde_json::from_slice(&fs::read(&filename).unwrap()).unwrap();
            legacy.as_object_mut().unwrap().remove("manifestOid");
            legacy.as_object_mut().unwrap().remove("repositoryId");
            fs::write(&filename, legacy.to_string()).unwrap();
            branch_contains_snapshot.set(true);
            let verified = reconcile(&app, &workspace, &query, None, read).unwrap();
            assert_eq!(verified["state"], "complete");
            assert_eq!(writes.get(), before);
            assert_eq!(
                fs::read(folder.join(format!("{id}.manifest.json"))).unwrap(),
                legacy_manifest
            );
        }
    }
    assert_eq!(refs.get(), 2);

    assert!(super::route(&hyper::Method::POST, "/api/github/backup/confirm").is_none());
}
