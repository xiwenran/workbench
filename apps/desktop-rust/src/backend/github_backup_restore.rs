use super::{
    backup, is_thread_id, remote_manifest, snapshot_tree, source, Failure, Output, Result,
    Workspace, REMOTE,
};
use crate::file_identity::Identity;
use cap_std::fs::Dir;
use hyper::StatusCode;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::ErrorKind,
    path::{Path, PathBuf},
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

#[test]
fn github_backup_restore_preview_checks_snapshot_and_reserves_no_files() {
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
    assert_eq!(fs::read(original).unwrap(), b"original");
    assert!(super::super::route(&hyper::Method::POST, "/api/github/backup/restore").is_none());
}
