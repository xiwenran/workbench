use super::{
    backup, checked_blob, is_thread_id, remote_manifest, run_backup, snapshot_tree, source, Active,
    Backend, Failure, Output, Receipt, Result, Workspace, MAX_PREVIEWS, PENDING, PREVIEW_TTL,
    READBACK_LIMIT, REMOTE, STORAGE,
};
use crate::{
    file_identity::{identify, Identity},
    workspace::DirectoryInput,
};
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions};
use hyper::StatusCode;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::{ErrorKind, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::Instant,
};

const INVALID: Failure = Failure(
    StatusCode::CONFLICT,
    "RESTORE_PREVIEW_STALE",
    "快照或项目关联已变化，请重新查看快照",
);
const OUTPUT: Failure = Failure(
    StatusCode::CONFLICT,
    "RESTORE_DIRECTORY_CHANGED",
    "恢复目录不可用或已被占用，请核对回执",
);
const REGISTER: Failure = Failure(
    StatusCode::CONFLICT,
    "RESTORE_REGISTRATION_FAILED",
    "文件已保存，新项目登记未完成，请核对恢复目录",
);
const BLOB_OUTPUT_LIMIT: u64 = 74 * 1024 * 1024;

pub(in crate::backend::github) struct Plan {
    id: String,
    project: String,
    project_name: String,
    repository: String,
    repository_id: u64,
    mapping: Value,
    commit: String,
    prefix: String,
    files: Vec<RestoreFile>,
    bytes: u64,
    root: PathBuf,
    root_identity: Identity,
}

struct RestoreFile {
    path: String,
    size: u64,
    digest: String,
    oid: String,
}

impl Plan {
    fn leaf(&self) -> String {
        format!("restored-{}", self.id)
    }

    fn destination(&self) -> PathBuf {
        self.root.join(self.leaf())
    }

    pub(in crate::backend::github) fn response(&self) -> Value {
        let files: Vec<_> = self
            .files
            .iter()
            .map(|file| json!({"path":file.path,"bytes":file.size,"sha256":file.digest}))
            .collect();
        json!({"id":self.id,"projectId":self.project,"projectName":self.project_name,"repository":self.repository,
            "commit":self.commit,"prefix":self.prefix,"destination":self.destination(),
            "files":files,"totalBytes":self.bytes})
    }
}

#[derive(Default)]
pub(in crate::backend::github) struct Pending(HashMap<String, (Instant, Plan)>);

impl Pending {
    pub(in crate::backend::github) fn remember(&mut self, plan: Plan) {
        self.0.retain(|_, (time, saved)| {
            time.elapsed() <= PREVIEW_TTL && saved.project != plan.project
        });
        if self.0.len() >= MAX_PREVIEWS {
            if let Some(oldest) = self
                .0
                .iter()
                .min_by_key(|(_, (time, _))| *time)
                .map(|(id, _)| id.clone())
            {
                self.0.remove(&oldest);
            }
        }
        self.0.insert(plan.id.clone(), (Instant::now(), plan));
    }

    fn checked(&self, id: &str, active: bool) -> Result<&Plan> {
        if active {
            return Err(PENDING);
        }
        if !is_thread_id(id) {
            return Err(INVALID);
        }
        let (time, plan) = self.0.get(id).ok_or(INVALID)?;
        if time.elapsed() > PREVIEW_TTL {
            return Err(INVALID);
        }
        Ok(plan)
    }

    pub(in crate::backend::github) fn describe(&self, id: &str, active: bool) -> Result<String> {
        let plan = self.checked(id, active)?;
        Ok(format!(
            "将 {} 的快照中 {} 个文件（{} 字节）恢复到以下新目录：\n{}",
            plan.repository,
            plan.files.len(),
            plan.bytes,
            plan.destination().display()
        ))
    }

    fn take(&mut self, id: &str, active: bool) -> Result<Plan> {
        self.checked(id, active)?;
        self.0.remove(id).map(|(_, plan)| plan).ok_or(INVALID)
    }
}

pub(in crate::backend::github) fn preview(
    app: &Path,
    workspace: &Workspace,
    input: &Value,
    mut read: impl FnMut(&[&str]) -> Result<Output>,
) -> Result<Plan> {
    if !input.as_object().is_some_and(|fields| fields.len() == 3) {
        return Err(INVALID);
    }
    let project = input["projectId"]
        .as_str()
        .filter(|value| {
            !value.is_empty() && value.len() <= 4096 && !value.chars().any(char::is_control)
        })
        .ok_or(INVALID)?;
    let commit = backup::hash(&input["commit"])?;
    let prefix = input["prefix"].as_str().ok_or(INVALID)?;
    let key = format!("{:x}", Sha256::digest(project.as_bytes()));
    let namespace = format!("workbench-snapshots/{}/", &key[..24]);
    let run = prefix
        .strip_prefix(&namespace)
        .filter(|id| is_thread_id(id))
        .ok_or(INVALID)?;

    let mapping = backup::mapped_project(app, workspace, project)?;
    let repository = super::super::full_name(&mapping["fullName"]).ok_or(INVALID)?;
    let repository_id = super::super::positive_id(&mapping["repositoryId"]).ok_or(INVALID)?;
    let listed = backup::snapshots(app, workspace, &json!({"projectId":project}), &mut read)?;
    if listed["repository"] != repository
        || !listed["snapshots"].as_array().is_some_and(|rows| {
            rows.iter()
                .any(|row| row["commit"] == commit && row["prefix"] == prefix && row["id"] == run)
        })
    {
        return Err(INVALID);
    }

    let object = backup::api(
        &mut read,
        &format!("repos/{repository}/git/commits/{commit}"),
        "{sha,tree:.tree.sha}",
    )?;
    if object["sha"] != commit {
        return Err(REMOTE);
    }
    let tree = backup::hash(&object["tree"])?;
    let snapshot = snapshot_tree(&mut read, repository, tree, prefix)?.ok_or(REMOTE)?;
    let result = backup::api(
        &mut read,
        &format!("repos/{repository}/git/trees/{snapshot}?recursive=1"),
        r#"{truncated,tree:[.tree[]|select(.type!="tree")|{path,type,mode,sha}]}"#,
    )?;
    let index = tree_index(&result)?;
    let manifest_oid = index.get("manifest.json").ok_or(REMOTE)?;
    let manifest = remote_manifest(&mut read, repository, manifest_oid)?;
    let (name, files, bytes) = manifest_files(&manifest, project, run, &index)?;

    let root = workspace.project_storage_root().to_path_buf();
    let folder = open_project_root(&root)?;
    let root_identity = source::directory_identity(&folder).map_err(|_| OUTPUT)?;
    let plan = Plan {
        id: uuid::Uuid::new_v4().to_string(),
        project: project.into(),
        project_name: name,
        repository: repository.into(),
        repository_id,
        mapping,
        commit: commit.into(),
        prefix: prefix.into(),
        files,
        bytes,
        root,
        root_identity,
    };
    verify_binding(app, workspace, &plan, &mut read)?;
    if source::directory_identity(&open_project_root(&plan.root)?).map_err(|_| OUTPUT)?
        != plan.root_identity
    {
        return Err(OUTPUT);
    }
    ensure_absent(&folder, &plan.leaf())?;
    Ok(plan)
}

fn tree_index(result: &Value) -> Result<HashMap<&str, &str>> {
    if result["truncated"] != false {
        return Err(REMOTE);
    }
    let rows = result["tree"]
        .as_array()
        .filter(|rows| rows.len() <= source::MAX_FILES + 1)
        .ok_or(REMOTE)?;
    let mut index = HashMap::with_capacity(rows.len());
    for row in rows {
        let path = row["path"].as_str().ok_or(REMOTE)?;
        if row["mode"] != "100644"
            || row["type"] != "blob"
            || index.insert(path, backup::hash(&row["sha"])?).is_some()
        {
            return Err(REMOTE);
        }
    }
    Ok(index)
}

fn manifest_files(
    manifest: &[u8],
    project: &str,
    run: &str,
    index: &HashMap<&str, &str>,
) -> Result<(String, Vec<RestoreFile>, u64)> {
    let value: Value = serde_json::from_slice(manifest).map_err(|_| REMOTE)?;
    if value["version"] != 1 || value["projectId"] != project || value["runId"] != run {
        return Err(REMOTE);
    }
    let name: String = value["projectName"]
        .as_str()
        .ok_or(REMOTE)?
        .trim()
        .chars()
        .filter(|character| !character.is_control())
        .take(70)
        .collect();
    if name.is_empty() {
        return Err(REMOTE);
    }
    let rows = value["files"]
        .as_array()
        .filter(|files| !files.is_empty() && files.len() + 1 == index.len())
        .ok_or(REMOTE)?;
    let mut folded = HashMap::<String, (String, bool)>::new();
    let mut files = Vec::with_capacity(rows.len());
    let mut total = 0u64;
    for row in rows {
        let path = row["path"]
            .as_str()
            .filter(|path| path.len() < 1024)
            .ok_or(REMOTE)?;
        let mut segments = path.split('/').peekable();
        let mut prefix = String::new();
        while let Some(segment) = segments.next() {
            if !source::safe_name(segment) || source::EXCLUDED.is_match(segment) {
                return Err(REMOTE);
            }
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(segment);
            let folder = segments.peek().is_some();
            let key = source::fold(&prefix);
            if let Some((existing, existing_folder)) = folded.get(&key) {
                if existing != &prefix || !*existing_folder || !folder {
                    return Err(REMOTE);
                }
            } else {
                folded.insert(key, (prefix.clone(), folder));
            }
        }
        if path.rsplit_once('.').is_some_and(|(_, ext)| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "exe" | "com" | "app" | "msi" | "dll" | "dylib" | "so"
            )
        }) {
            return Err(REMOTE);
        }
        let size = row["bytes"]
            .as_u64()
            .filter(|size| *size <= source::MAX_FILE)
            .ok_or(REMOTE)?;
        let digest = row["sha256"]
            .as_str()
            .filter(|digest| {
                digest.len() == 64
                    && digest
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            })
            .ok_or(REMOTE)?;
        let oid = *index.get(format!("files/{path}").as_str()).ok_or(REMOTE)?;
        if row.get("gitSha").is_some_and(|recorded| recorded != oid) {
            return Err(REMOTE);
        }
        total += size;
        if total > source::MAX_TOTAL {
            return Err(REMOTE);
        }
        files.push(RestoreFile {
            path: path.into(),
            size,
            digest: digest.into(),
            oid: oid.into(),
        });
    }
    if value["totalBytes"] != total {
        return Err(REMOTE);
    }
    Ok((name, files, total))
}

fn open_project_root(root: &Path) -> Result<Dir> {
    if dunce::canonicalize(root).ok().as_deref() != Some(root) {
        return Err(OUTPUT);
    }
    source::open_root(root).map_err(|_| OUTPUT)
}

fn ensure_absent(parent: &Dir, leaf: &str) -> Result<()> {
    if parent
        .symlink_metadata(leaf)
        .is_err_and(|error| error.kind() == ErrorKind::NotFound)
    {
        Ok(())
    } else {
        Err(OUTPUT)
    }
}

fn verify_binding(
    app: &Path,
    workspace: &Workspace,
    plan: &Plan,
    read: &mut impl FnMut(&[&str]) -> Result<Output>,
) -> Result<()> {
    let metadata = backup::api(
        read,
        &format!("repos/{}", plan.repository),
        "{id,fullName:.full_name}",
    )?;
    if metadata["id"] != plan.repository_id
        || metadata["fullName"] != plan.repository
        || backup::mapped_project(app, workspace, &plan.project)? != plan.mapping
        || workspace.project_storage_root() != plan.root
    {
        return Err(INVALID);
    }
    Ok(())
}

pub(in crate::backend::github) async fn start(backend: Arc<Backend>, id: String) -> Result<Value> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    tokio::task::spawn_blocking(move || {
        let plan = backend
            .github
            .lock()
            .map_err(|_| STORAGE)
            .and_then(|mut state| {
                let active = state.backup.active.is_some();
                let plan = state.backup.restores.take(&id, active)?;
                state.backup.active = Some(id.clone());
                Ok(plan)
            });
        let plan = match plan {
            Ok(plan) => plan,
            Err(error) => {
                let _ = tx.send(Err(error));
                return;
            }
        };
        let _job = Active {
            backend: &backend,
            id: &id,
        };
        let app = &backend.engine.app_data;
        let mut receipt = match new_receipt(app, &plan) {
            Ok(receipt) => receipt,
            Err(error) => {
                let _ = tx.send(Err(error));
                return;
            }
        };
        let _ = tx.send(Ok(receipt.row.clone()));
        finish(&mut receipt, app, &backend.workspace, &plan, |args| {
            let limit = if args[5].contains("/git/blobs/") {
                BLOB_OUTPUT_LIMIT
            } else {
                READBACK_LIMIT
            };
            run_backup(app, args, None, limit)
        });
    });
    rx.await.map_err(|_| STORAGE)?
}

fn new_receipt<'a>(app: &'a Path, plan: &Plan) -> Result<Receipt<'a>> {
    let row = json!({"id":plan.id,"repository":plan.repository,"prefix":plan.prefix,"commit":plan.commit,
        "restoreTarget":plan.destination(),"state":"restoring","message":"正在下载并核对快照文件。"});
    Receipt::new(app, &plan.id, row)
}

fn finish(
    receipt: &mut Receipt<'_>,
    app: &Path,
    workspace: &Workspace,
    plan: &Plan,
    mut read: impl FnMut(&[&str]) -> Result<Output>,
) {
    let (state, message) = match write_files(receipt, app, workspace, plan, &mut read) {
        Ok(()) => ("restored", "文件已校验并登记为新项目。"),
        Err(Failure(_, _, message)) => ("partial", message),
    };
    receipt.row["state"] = state.into();
    receipt.row["message"] = message.into();
    if receipt.save().is_err() {
        eprintln!("工作台 GitHub 恢复回执更新失败，原回执保留");
    }
}

fn write_files(
    receipt: &mut Receipt<'_>,
    app: &Path,
    workspace: &Workspace,
    plan: &Plan,
    read: &mut impl FnMut(&[&str]) -> Result<Output>,
) -> Result<()> {
    verify_binding(app, workspace, plan, read)?;
    let mut staged = tempfile::tempfile().map_err(|_| OUTPUT)?;
    for file in &plan.files {
        let blob = backup::api(
            read,
            &format!("repos/{}/git/blobs/{}", plan.repository, file.oid),
            "{sha,size,content,encoding}",
        )?;
        let bytes = checked_blob(&blob, &file.oid, file.size)?;
        if bytes.len() as u64 != file.size
            || !matches_digest(file, &bytes)
            || source::SECRET.is_match(&bytes)
            || source::binary(&bytes)
        {
            return Err(REMOTE);
        }
        staged.write_all(&bytes).map_err(|_| OUTPUT)?;
    }
    verify_binding(app, workspace, plan, read)?;
    staged.seek(SeekFrom::Start(0)).map_err(|_| OUTPUT)?;
    let root = open_project_root(&plan.root)?;
    if source::directory_identity(&root).map_err(|_| OUTPUT)? != plan.root_identity {
        return Err(OUTPUT);
    }
    let leaf = plan.leaf();
    let output = create_directory(&root, &leaf)?;
    let identity = source::directory_identity(&output).map_err(|_| OUTPUT)?;
    let destination = plan.destination();
    receipt.row["restoredPath"] = serde_json::to_value(&destination).map_err(|_| OUTPUT)?;
    receipt.row["restoreIdentity"] = serde_json::to_value(&identity).map_err(|_| OUTPUT)?;
    receipt.row["message"] = "正在保存已校验的文件。".into();
    receipt.save()?;

    let mut directories = HashMap::new();
    let mut installed = Vec::with_capacity(plan.files.len());
    for file in &plan.files {
        check_destination(plan, &identity)?;
        let mut bytes = vec![0; file.size as usize];
        staged.read_exact(&mut bytes).map_err(|_| OUTPUT)?;
        if !matches_digest(file, &bytes) {
            return Err(OUTPUT);
        }
        let (parent, name) = file
            .path
            .rsplit_once('/')
            .unwrap_or(("", file.path.as_str()));
        let target = owned_directory(&output, parent, &mut directories, true)?;
        let mut options = OpenOptions::new();
        options
            .read(true)
            .write(true)
            .create_new(true)
            .follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut written = target.open_with(name, &options).map_err(|_| OUTPUT)?;
        written
            .write_all(&bytes)
            .and_then(|_| written.sync_all())
            .map_err(|_| OUTPUT)?;
        written
            .seek(SeekFrom::Start(0))
            .and_then(|_| written.read_exact(&mut bytes))
            .map_err(|_| OUTPUT)?;
        if !matches_digest(file, &bytes) {
            return Err(OUTPUT);
        }
        let meta = written.metadata().map_err(|_| OUTPUT)?;
        let stamp = meta.modified().map_err(|_| OUTPUT)?;
        let file_id = identify(&written.into_std()).map_err(|_| OUTPUT)?;
        installed.push((parent, name, file_id, stamp, bytes.len() as u64));
    }

    let actual = check_destination(plan, &identity)?;
    for (parent, name, file_id, stamp, size) in installed {
        let dir = owned_directory(&actual, parent, &mut directories, false)?;
        let mut options = OpenOptions::new();
        options.read(true).follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NONBLOCK);
        }
        let file = dir.open_with(name, &options).map_err(|_| OUTPUT)?;
        let meta = file.metadata().map_err(|_| OUTPUT)?;
        if !meta.is_file()
            || meta.len() != size
            || meta.modified().map_err(|_| OUTPUT)? != stamp
            || identify(&file.into_std()).map_err(|_| OUTPUT)? != file_id
        {
            return Err(OUTPUT);
        }
    }
    let input = DirectoryInput::parse(
        &json!({"cwd":destination,"name":format!("{}（恢复）",plan.project_name)}),
        true,
    )
    .map_err(|_| REGISTER)?;
    workspace
        .register_restored_directory(input, &identity)
        .map_err(|_| REGISTER)?;
    check_destination(plan, &identity)?;
    Ok(())
}

fn check_destination(plan: &Plan, identity: &Identity) -> Result<Dir> {
    let root = open_project_root(&plan.root)?;
    if source::directory_identity(&root).map_err(|_| OUTPUT)? != plan.root_identity {
        return Err(OUTPUT);
    }
    let current = root.open_dir_nofollow(plan.leaf()).map_err(|_| OUTPUT)?;
    if source::directory_identity(&current).map_err(|_| OUTPUT)? != *identity {
        return Err(OUTPUT);
    }
    Ok(current)
}

fn create_directory(root: &Dir, name: &str) -> Result<Dir> {
    #[cfg(unix)]
    {
        use cap_std::fs::{DirBuilder, DirBuilderExt};
        root.create_dir_with(name, DirBuilder::new().mode(0o700))
            .map_err(|_| OUTPUT)?;
    }
    #[cfg(not(unix))]
    root.create_dir(name).map_err(|_| OUTPUT)?;
    let folder = root.open_dir_nofollow(name).map_err(|_| OUTPUT)?;
    if folder.entries().map_err(|_| OUTPUT)?.next().is_some() {
        return Err(OUTPUT);
    }
    Ok(folder)
}

fn owned_directory(
    root: &Dir,
    relative: &str,
    ids: &mut HashMap<String, Identity>,
    create: bool,
) -> Result<Dir> {
    let mut dir = root.try_clone().map_err(|_| OUTPUT)?;
    let mut prefix = String::new();
    for part in relative.split('/').filter(|part| !part.is_empty()) {
        let key = if prefix.is_empty() {
            part.to_owned()
        } else {
            format!("{prefix}/{part}")
        };
        dir = match ids.get(&key) {
            Some(expected) => {
                let opened = dir.open_dir_nofollow(part).map_err(|_| OUTPUT)?;
                if source::directory_identity(&opened).map_err(|_| OUTPUT)? != *expected {
                    return Err(OUTPUT);
                }
                opened
            }
            None if create => {
                let opened = create_directory(&dir, part)?;
                ids.insert(
                    key.clone(),
                    source::directory_identity(&opened).map_err(|_| OUTPUT)?,
                );
                opened
            }
            None => return Err(OUTPUT),
        };
        prefix = key;
    }
    Ok(dir)
}

fn matches_digest(file: &RestoreFile, bytes: &[u8]) -> bool {
    format!("{:x}", Sha256::digest(bytes)) == file.digest
}
#[test]
fn github_backup_restore_writes_verified_files_and_rejects_replaced_directories() {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use std::fs;
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let app = root.join("app");
    let projects = root.join("projects");
    fs::create_dir(&app).unwrap();
    fs::create_dir(&projects).unwrap();
    let workspace = Workspace::new(app.clone(), projects.clone());
    let created = workspace
        .create_project(&json!({"name":"恢复样本"}))
        .unwrap();
    let source_project = &created["project"];
    let project = format!("content:{}", source_project["id"].as_str().unwrap());
    let existing_project = Path::new(source_project["path"].as_str().unwrap());
    let original = existing_project.join("note.txt");
    fs::write(&original, b"original").unwrap();
    fs::write(app.join("github-mappings.json"),json!([{"localProjectId":project,"repositoryId":9,
        "fullName":"sample/archive","url":"https://github.com/sample/archive","updatedAt":"2026-11-18T00:00:00Z"}]).to_string()).unwrap();

    let snapshot_id = uuid::Uuid::new_v4().to_string();
    let namespace = format!("{:x}", Sha256::digest(project.as_bytes()));
    let prefix = format!("workbench-snapshots/{}/{snapshot_id}", &namespace[..24]);
    let contents = b"from backup";
    let oid = source::blob_oid(contents);
    let manifest = json!({"version":1,"projectId":project,"projectName":"样本","runId":snapshot_id,"totalBytes":contents.len(),
        "files":[{"path":"notes/one.txt","bytes":contents.len(),"sha256":format!("{:x}",Sha256::digest(contents))}]})
        .to_string().into_bytes();
    let manifest_oid = source::blob_oid(&manifest);
    let commit = "a".repeat(40);
    let tree = "b".repeat(40);
    let tree_root = "c".repeat(40);
    let tree_namespace = "d".repeat(40);
    let tree_snapshot = "e".repeat(40);
    let corrupt = std::cell::Cell::new(false);
    let tree_row = |name: &str, sha: &str| json!({"truncated":false,"tree":[{"path":name,"mode":"040000","type":"tree","sha":sha}]});
    let blob = |sha: &str, bytes: &[u8]| json!({"sha":sha,"size":bytes.len(),"encoding":"base64","content":STANDARD.encode(bytes)});
    let read = |args: &[&str]| {
        assert_eq!(
            &args[..5],
            ["api", "--hostname", "github.com", "--method", "GET"]
        );
        let value = match args[5] {
            "repos/sample/archive" => json!({"id":9,"fullName":"sample/archive","branch":"main"}),
            "repos/sample/archive/commits/main" => json!({"sha":commit,"tree":tree}),
            url if url == format!("repos/sample/archive/git/commits/{commit}") => {
                json!({"sha":commit,"tree":tree})
            }
            url if url == format!("repos/sample/archive/git/trees/{tree}") => {
                tree_row("workbench-snapshots", &tree_root)
            }
            url if url == format!("repos/sample/archive/git/trees/{tree_root}") => {
                tree_row(&namespace[..24], &tree_namespace)
            }
            url if url == format!("repos/sample/archive/git/trees/{tree_namespace}") => {
                tree_row(&snapshot_id, &tree_snapshot)
            }
            url if url
                == format!("repos/sample/archive/git/trees/{tree_namespace}?recursive=1") =>
            {
                json!({"truncated":false,"tree":[{"path":format!("{snapshot_id}/manifest.json"),"type":"blob","mode":"100644","sha":manifest_oid}]})
            }
            url if url == format!("repos/sample/archive/git/trees/{tree_snapshot}?recursive=1") => {
                json!({"truncated":false,"tree":[{"path":"manifest.json","type":"blob","mode":"100644","sha":manifest_oid},
                    {"path":"files/notes/one.txt","type":"blob","mode":"100644","sha":oid}]})
            }
            url if url == format!("repos/sample/archive/git/blobs/{manifest_oid}") => {
                blob(&manifest_oid, &manifest)
            }
            url if url == format!("repos/sample/archive/git/blobs/{oid}") => {
                blob(&oid, if corrupt.get() { b"damaged" } else { contents })
            }
            _ => panic!("unexpected restore GET"),
        };
        Ok(Output {
            success: true,
            stdout: value.to_string().into_bytes(),
            stderr: Vec::new(),
        })
    };
    let query = json!({"projectId":project,"commit":commit,"prefix":prefix});
    let plan = preview(&app, &workspace, &query, read).unwrap();
    assert_eq!(plan.response()["totalBytes"], contents.len());
    assert_eq!(plan.response()["files"][0]["path"], "notes/one.txt");
    assert!(plan.destination().starts_with(&projects));
    assert!(!plan.destination().exists());
    assert!(!app.join("project-backups").exists());
    let mut pending = Pending::default();
    let id = plan.id.clone();
    pending.remember(plan);
    assert!(pending.take(&id, true).is_err());
    let plan = pending.take(&id, false).unwrap();
    assert!(pending.take(&id, false).is_err());
    let mut receipt = new_receipt(&app, &plan).unwrap();
    finish(&mut receipt, &app, &workspace, &plan, read);
    assert_eq!(
        receipt.row["state"], "restored",
        "{}",
        receipt.row["message"]
    );
    assert_eq!(
        fs::read(plan.destination().join("notes/one.txt")).unwrap(),
        contents
    );
    assert_eq!(
        workspace.directories().unwrap()["directories"][0]["status"],
        "available"
    );
    fs::rename(plan.destination(), projects.join("moved-fixture")).unwrap();
    fs::create_dir(plan.destination()).unwrap();
    assert_eq!(
        workspace.directories().unwrap()["directories"][0]["status"],
        "unavailable"
    );
    assert_eq!(
        backup::receipt(&id, &receipt.row, false).unwrap()["state"],
        "partial"
    );
    let receipt_path = app
        .join("project-backups")
        .join(format!("{id}.receipt.json"));
    fs::rename(&receipt_path, root.join("moved-receipt.fixture")).unwrap();
    assert_eq!(
        workspace.directories().unwrap()["directories"][0]["status"],
        "unavailable"
    );

    let occupied = preview(&app, &workspace, &query, read).unwrap();
    fs::create_dir(occupied.destination()).unwrap();
    let marker = occupied.destination().join("keep.txt");
    fs::write(&marker, b"keep").unwrap();
    let mut receipt = new_receipt(&app, &occupied).unwrap();
    finish(&mut receipt, &app, &workspace, &occupied, read);
    assert_eq!(receipt.row["state"], "partial");
    assert_eq!(fs::read(marker).unwrap(), b"keep");
    let damaged = preview(&app, &workspace, &query, read).unwrap();
    corrupt.set(true);
    let mut receipt = new_receipt(&app, &damaged).unwrap();
    finish(&mut receipt, &app, &workspace, &damaged, read);
    assert_eq!(receipt.row["state"], "partial");
    assert!(!damaged.destination().exists());
    assert_eq!(fs::read(original).unwrap(), b"original");
    assert!(super::super::route(&hyper::Method::POST, "/api/github/backup/restore").is_none());
}
