use super::super::{ambient, directory_current, ensure_dir, read_limited, write_new, Backend};
use crate::backend::publishing::{
    observe_qianfan_promotion_task, submit_qianfan_promotion, verify_qianfan_promotion,
};
use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::ErrorKind,
    path::{Path, PathBuf},
};

const LIMIT: u64 = 65_536;
struct Journal {
    directory: Dir,
    path: PathBuf,
    _lock: File,
}
impl Journal {
    fn open(app: &Path, plan: &Value) -> Result<Self, String> {
        let product = plan["productId"].as_str().ok_or("特价商品编号缺失")?;
        let seller = plan["sellerId"].as_str().ok_or("特价卖家编号缺失")?;
        let root = ambient(app)?;
        directory_current(app, &root)?;
        let key = format!("{:x}", Sha256::digest(json!([seller, product]).to_string()));
        let base = ensure_dir(
            &ensure_dir(&root, "product-workspace")?,
            "qianfan-promotion-submissions",
        )?;
        let directory = ensure_dir(&base, &key)?;
        let path = app
            .join("product-workspace")
            .join("qianfan-promotion-submissions")
            .join(key);
        directory_current(&path, &directory)?;
        let mut options = OpenOptions::new();
        options
            .read(true)
            .write(true)
            .create(true)
            .follow(FollowSymlinks::No);
        let lock = directory
            .open_with("state.lock", &options)
            .map_err(|_| "特价提交登记锁无法打开")?
            .into_std();
        if !lock.metadata().is_ok_and(|meta| meta.is_file())
            || !crate::file_identity::identify(&lock).is_ok_and(|id| id.links == 1)
        {
            return Err("特价提交登记锁状态无效".into());
        }
        lock.try_lock().map_err(|_| "原商品的特价操作正在进行")?;
        Ok(Self {
            directory,
            path,
            _lock: lock,
        })
    }
    fn current(&self) -> Result<(), String> {
        directory_current(&self.path, &self.directory)
    }
    fn get(&self, revision: &str, phase: &str) -> Result<Option<Value>, String> {
        self.current()?;
        let name = format!("{revision}.{phase}.json");
        match self.directory.symlink_metadata(&name) {
            Ok(_) => (),
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err("千帆特价历史记录无法读取".into()),
        }
        let record: Value = serde_json::from_slice(&read_limited(&self.directory, &name, LIMIT)?)
            .map_err(|_| "千帆特价历史记录格式无效")?;
        if record["planRevision"] != revision || record["phase"] != phase {
            return Err("千帆特价历史记录编号不符".into());
        }
        Ok(Some(record))
    }
    fn put(&self, revision: &str, phase: &str, detail: Value) -> Result<(), String> {
        self.current()?;
        let name = format!("{revision}.{phase}.json");
        let record = json!({"planRevision":revision,"phase":phase,"detail":detail});
        write_new(
            &self.directory,
            &name,
            &serde_json::to_vec(&record).map_err(|_| "千帆特价记录无法生成")?,
        )?;
        #[cfg(unix)]
        self.directory
            .try_clone()
            .and_then(|dir| dir.into_std_file().sync_all())
            .map_err(|_| "千帆特价记录无法同步")?;
        self.current()
    }
    fn guard_fresh(&self, revision: &str) -> Result<(), String> {
        self.current()?;
        for entry in self
            .directory
            .entries()
            .map_err(|_| "原特价提交记录无法核对")?
        {
            let entry = entry.map_err(|_| "原特价提交记录无法读取")?;
            let name = entry.file_name();
            let Some(existing) = name
                .to_str()
                .and_then(|name| name.strip_suffix(".attempt.json"))
            else {
                continue;
            };
            if existing == revision || self.get(existing, "verified")?.is_none() {
                return Err(format!("本商品已有待回查的原特价计划 {existing}"));
            }
        }
        Ok(())
    }
}

pub(super) fn run(
    backend: &Backend,
    binding: &[String; 3],
    plan: &Value,
    editor: Option<&Value>,
    submit: bool,
    guard: &impl Fn() -> Result<(), String>,
    preflight: impl FnOnce() -> Result<(), String>,
) -> Result<Value, String> {
    if plan["windowId"] != binding[1] || plan["shopName"] != binding[2] {
        return Err("请用原比特窗口和店铺处理特价计划".into());
    }
    let revision = plan["planRevision"].as_str().ok_or("原特价计划版本无效")?;
    guard()?;
    let journal = Journal::open(&backend.engine.app_data, plan)?;
    let current = || {
        guard()?;
        journal.current()
    };
    let response = |state: &str,
                    task: Option<&str>,
                    activity: Option<&str>,
                    reason: Option<&str>| {
        json!({
            "planRevision":revision,"state":state,"productId":plan["productId"],"sellerId":plan["sellerId"],
            "taskId":task,"activityId":activity,"reason":reason,
        })
    };
    let mut fresh_submission = false;
    let mut last_reason = None;
    if journal.get(revision, "attempt")?.is_none() {
        if !submit {
            return Err("原特价计划尚无提交记录".into());
        }
        let editor = editor.ok_or("请先填写并核对原千帆活动表单")?;
        journal.guard_fresh(revision)?;
        preflight()?;
        current()?;
        let attempted = std::cell::Cell::new(false);
        let result = submit_qianfan_promotion(
            backend,
            binding,
            plan,
            editor,
            &current,
            || {
                current()?;
                journal.put(
                    revision,
                    "attempt",
                    json!({"productId":plan["productId"],"sellerId":plan["sellerId"]}),
                )?;
                attempted.set(true);
                Ok(())
            },
            |task| {
                current()?;
                journal.put(revision, "task", json!({"taskId":task}))
            },
        );
        fresh_submission = true;
        match result {
            Ok(activity) => journal.put(revision, "activity", json!({"activityId":activity}))?,
            Err(reason) if attempted.get() => last_reason = Some(reason),
            Err(reason) => return Err(reason),
        }
    }
    current()?;
    let task = journal.get(revision, "task")?;
    let Some(task) = task
        .as_ref()
        .and_then(|record| record["detail"]["taskId"].as_str())
    else {
        return Ok(response("unknown", None, None, last_reason.as_deref()));
    };
    let mut activity = journal.get(revision, "activity")?;
    if activity.is_none() && !fresh_submission {
        if let Some(editor) = editor {
            match observe_qianfan_promotion_task(backend, binding, plan, editor, task, &current) {
                Ok(id) => {
                    journal.put(revision, "activity", json!({"activityId":id}))?;
                    activity = journal.get(revision, "activity")?;
                }
                Err(reason) => last_reason = Some(reason),
            }
        }
    }
    let Some(activity) = activity
        .as_ref()
        .and_then(|record| record["detail"]["activityId"].as_str())
    else {
        return Ok(response(
            "task_pending",
            Some(task),
            None,
            last_reason.as_deref(),
        ));
    };
    match verify_qianfan_promotion(backend, binding, plan, activity, &current) {
        Ok(()) => {
            if journal.get(revision, "verified")?.is_none() {
                journal.put(
                    revision,
                    "verified",
                    json!({"activityId":activity,"taskId":task}),
                )?;
            }
            Ok(response("verified", Some(task), Some(activity), None))
        }
        Err(reason) => Ok(response(
            "activity_pending_check",
            Some(task),
            Some(activity),
            Some(&reason),
        )),
    }
}

#[cfg(test)]
#[test]
fn qianfan_promotion_submission_blocks_new_versions_until_verified() {
    let temp = tempfile::tempdir().unwrap();
    let dir = dunce::canonicalize(temp.path()).unwrap();
    let app = json!({"sellerId":"seller","productId":"product"});
    let one = "a".repeat(64);
    let two = "b".repeat(64);
    let journal = Journal::open(&dir, &app).unwrap();
    assert!(journal.guard_fresh(&one).is_ok());
    journal.put(&one, "attempt", json!({})).unwrap();
    assert!(journal.guard_fresh(&two).is_err());
    assert!(journal.put(&one, "attempt", json!({})).is_err());
    journal.put(&one, "task", json!({"taskId":"t"})).unwrap();
    assert!(journal.guard_fresh(&two).is_err());
    journal.put(&one, "verified", json!({})).unwrap();
    assert!(journal.guard_fresh(&two).is_ok());
}

pub(super) fn with_verified<R>(
    backend: &Backend,
    binding: &[String; 3],
    plan: &Value,
    guard: &impl Fn() -> Result<(), String>,
    consume: impl FnOnce(&str, &dyn Fn() -> Result<(), String>) -> Result<R, String>,
) -> Result<R, String> {
    if plan["windowId"] != binding[1] || plan["shopName"] != binding[2] {
        return Err("请用原千帆店铺和窗口核对特价结果".into());
    }
    let revision = plan["planRevision"].as_str().ok_or("原特价版本缺失")?;
    guard()?;
    let journal = Journal::open(&backend.engine.app_data, plan)?;
    let current = || {
        guard()?;
        journal.current()
    };
    let verified = journal
        .get(revision, "verified")?
        .ok_or("请先回查并确认原千帆活动已生效")?;
    let task = journal.get(revision, "task")?.ok_or("原特价任务未核实")?;
    let activity = journal
        .get(revision, "activity")?
        .ok_or("原特价活动未核实")?;
    let id = verified["detail"]["activityId"]
        .as_str()
        .filter(|id| *id == activity["detail"]["activityId"])
        .ok_or("原特价活动归属不符")?;
    if !verified["detail"]["taskId"].is_string()
        || verified["detail"]["taskId"] != task["detail"]["taskId"]
        || (!plan["activity"]["activityId"].is_null() && plan["activity"]["activityId"] != id)
    {
        return Err("原特价任务与核验结果不符".into());
    }
    verify_qianfan_promotion(backend, binding, plan, id, &current)?;
    current()?;
    consume(id, &current)
}
