use super::{
    current_directory, identify, record_write::create, Anchor, Dir, Identity, Workspace,
    COLLECTIONS, JOB_RECORD, RECORD_LIMIT,
};
use crate::workspace::{history::writes::ensure_dir, projects::now};
use cap_fs_ext::DirExt;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{error::Error, path::PathBuf};

pub(crate) struct LinkRun {
    root: Anchor,
    pub(crate) project: String,
    pub(crate) id: String,
    dir: Dir,
    identity: Identity,
    path: PathBuf,
    job: Value,
    initial: Vec<u8>,
}

impl LinkRun {
    pub(crate) fn start(
        workspace: &Workspace,
        project: &str,
        request: &Value,
        target: &str,
    ) -> Result<Self, Box<dyn Error>> {
        let root = Anchor::open(workspace, project)?;
        let collections = ensure_dir(&ensure_dir(&root.dir, "research")?, "collections")?;
        let parent_identity = identify(&collections.try_clone()?.into_std_file())?;
        let parent_path = root.path.join(COLLECTIONS);
        root.check(workspace, project)?;
        if !current_directory(&parent_path, &parent_identity) {
            return Err("采集记录目录已变化，请刷新后重试".into());
        }
        let id = uuid::Uuid::new_v4().to_string();
        collections.create_dir(&id)?;
        let dir = collections.open_dir_nofollow(&id)?;
        let path = parent_path.join(&id);
        let identity = identify(&dir.try_clone()?.into_std_file())?;
        let job = json!({"id":id,"projectId":project,"source":"link","target":target,"createdAt":now()?,
            "status":"running","title":"正在采集","message":"采集进行中，结果会保存到当前项目。","warnings":[],"items":[]});
        let initial = serde_json::to_vec_pretty(&job)?;
        let run = Self {
            root,
            project: project.into(),
            id,
            dir,
            identity,
            path,
            job,
            initial,
        };
        run.check(workspace)?;
        create(
            &run.dir,
            "request.json",
            &serde_json::to_vec_pretty(request)?,
        )?;
        run.check(workspace)?;
        JOB_RECORD.save(&run.dir, None, &run.initial, || run.check(workspace))?;
        Ok(run)
    }

    pub(crate) fn status(&self) -> Value {
        self.job.clone()
    }

    pub(crate) fn finish(
        mut self,
        workspace: &Workspace,
        result: Result<(Value, String), String>,
    ) -> Result<(), Box<dyn Error>> {
        self.check(workspace)?;
        match result {
            Ok((observed, body)) => self.save_evidence(workspace, &observed, &body)?,
            Err(error) => {
                self.job["status"] = json!("failed");
                self.job["title"] = json!("采集未完成");
                self.job["message"] = json!(error);
            }
        }
        let bytes = serde_json::to_vec_pretty(&self.job)?;
        if bytes.len() as u64 > RECORD_LIMIT {
            return Err("作品记录超过可保存大小".into());
        }
        self.check(workspace)?;
        JOB_RECORD.save(&self.dir, Some(&self.initial), &bytes, || {
            self.check(workspace)
        })
    }

    fn save_evidence(
        &mut self,
        workspace: &Workspace,
        observed: &Value,
        body: &str,
    ) -> Result<(), Box<dyn Error>> {
        let id = uuid::Uuid::new_v4().to_string();
        let directory = ensure_dir(&self.dir, "evidence")?;
        directory.create_dir(&id)?;
        let leaf = directory.open_dir_nofollow(&id)?;
        let leaf_path = self.path.join("evidence").join(&id);
        let leaf_id = identify(&leaf.try_clone()?.into_std_file())?;
        self.check(workspace)?;
        if !current_directory(&leaf_path, &leaf_id) {
            return Err("作品证据目录已变化".into());
        }
        let data = &observed["item"];
        let record = json!({"version":1,"runId":id,"observedAt":now()?,"status":observed["status"],
            "kind":observed["kind"],"source":observed["source"],"target":observed["target"],
            "data":data,"warnings":observed["warnings"],
            "evidence":[{"url":observed["target"],"file":"source-0.txt","sha256":format!("{:x}",Sha256::digest(body.as_bytes()))}]});
        create(&leaf, "source-0.txt", body.as_bytes())?;
        if !current_directory(&leaf_path, &leaf_id) {
            return Err("作品证据目录已变化".into());
        }
        create(
            &leaf,
            "observation.json",
            &serde_json::to_vec_pretty(&record)?,
        )?;
        if !current_directory(&leaf_path, &leaf_id) {
            return Err("作品证据目录已变化".into());
        }
        let status = if observed["status"] == "ok" {
            "complete"
        } else {
            "partial"
        };
        self.job["target"] = observed["target"].clone();
        self.job["status"] = json!(status);
        self.job["title"] = data["title"].clone();
        self.job["message"] = json!(if status == "complete" {
            "采集内容已保存。"
        } else {
            "已保存本次可取得的内容，覆盖范围有限。"
        });
        self.job["items"] = json!([data]);
        self.job["warnings"] = observed["warnings"].clone();
        self.job["evidencePath"] = json!(format!("{COLLECTIONS}/{}/evidence/{id}", self.id));
        Ok(())
    }

    fn check(&self, workspace: &Workspace) -> Result<(), Box<dyn Error>> {
        self.root.check(workspace, &self.project)?;
        if !current_directory(&self.path, &self.identity) {
            return Err("采集任务目录已变化".into());
        }
        Ok(())
    }
}

#[cfg(test)]
#[test]
fn research_link_jobs_only_report_saved_results_after_evidence() {
    use super::{read, read_active, Read};
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let app = crate::profile::safe_subdir(&root, "app").unwrap();
    let projects = crate::profile::safe_subdir(&root, "projects").unwrap();
    let workspace = Workspace::new(app, projects);
    let boot = workspace.bootstrap().unwrap();
    let project = &boot["businessWorkspaces"]["research"];
    let project_id = project["id"].as_str().unwrap();
    let other = boot["businessWorkspaces"]["products"]["id"]
        .as_str()
        .unwrap();
    let request = json!({"source":"link","input":"https://example.com/fixture"});
    let target = request["input"].as_str().unwrap();
    assert!(LinkRun::start(&workspace, other, &request, target).is_err());
    let run = LinkRun::start(&workspace, project_id, &request, target).unwrap();
    let id = run.id.clone();
    assert_eq!(
        read_active(&workspace, project_id, Read::Job(&id), Some(&id)).unwrap()["status"],
        "running"
    );
    assert_eq!(
        read(&workspace, project_id, Read::Job(&id)).unwrap()["status"],
        "unknown"
    );
    run.finish(
        &workspace,
        Ok((
            json!({"status":"ok","source":"public-html","kind":"webpage","target":target,
        "warnings":[],"item":{"title":"样例作品","text":"原文","comments":[]}}),
            "source page".to_owned(),
        )),
    )
    .unwrap();
    let job = read(&workspace, project_id, Read::Job(&id)).unwrap();
    assert_eq!(job["status"], "complete");
    let evidence = PathBuf::from(project["path"].as_str().unwrap())
        .join(job["evidencePath"].as_str().unwrap());
    assert_eq!(
        std::fs::read(evidence.join("source-0.txt")).unwrap(),
        b"source page"
    );
    let failed = LinkRun::start(&workspace, project_id, &request, target).unwrap();
    let failed_id = failed.id.clone();
    failed
        .finish(&workspace, Err("公开正文未取得".into()))
        .unwrap();
    let job = read(&workspace, project_id, Read::Job(&failed_id)).unwrap();
    assert_eq!(job["status"], "failed");
    assert!(job["evidencePath"].is_null());
}
