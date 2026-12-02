use super::{execute, valid_id, valid_name, valid_remote, Source};
use crate::{
    backend::products::{product_scope, project_directory, source_parent, Backend},
    conversations::is_thread_id,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use uuid::Uuid;

const EXPIRY: Duration = Duration::from_secs(900);
const MAX_DRAFTS: usize = 16;

#[derive(Default)]
pub(in crate::backend) struct Board(Mutex<Vec<Arc<Draft>>>, Mutex<Vec<DirectoryDraft>>);

#[derive(Clone, PartialEq, Eq)]
pub(super) struct DirectoryDraft {
    pub thread: String,
    pub turn: String,
    pub project: String,
    pub batch: String,
    pub manifest: String,
    pub accepted: bool,
    expires: Instant,
}

impl Board {
    pub(super) fn remember_directory(&self, thread: &str, turn: &str, project: &str, batch: &str, manifest: &str) -> Result<(), String> {
        let now = Instant::now();
        let mut rows = self.1.lock().map_err(|_| "目录清单暂不可读取")?;
        rows.retain(|row| row.expires > now && row.thread != thread);
        if rows.len() >= MAX_DRAFTS {
            return Err("待确认的目录清单过多，请稍后再试".into());
        }
        rows.push(DirectoryDraft {
            thread: thread.into(), turn: turn.into(), project: project.into(),
            batch: batch.into(), manifest: manifest.into(), accepted: false, expires: now + EXPIRY,
        });
        Ok(())
    }

    pub(super) fn directory(&self, thread: &str, turn: &str) -> Result<Option<DirectoryDraft>, String> {
        let now = Instant::now();
        let mut rows = self.1.lock().map_err(|_| "目录清单暂不可读取")?;
        rows.retain(|row| row.expires > now);
        Ok(rows.iter().find(|row| row.thread == thread && row.turn == turn).cloned())
    }

    pub(super) fn accept_directory(&self, expected: &DirectoryDraft, commit: &dyn Fn() -> Result<(), String>) -> Result<(), String> {
        let mut rows = self.1.lock().map_err(|_| "目录清单暂不可读取")?;
        let pending = rows.iter_mut().find(|row| **row == *expected && !row.accepted && row.expires > Instant::now())
            .ok_or("原会话的上传确认已失效，请回查原批次")?;
        commit()?;
        pending.accepted = true;
        Ok(())
    }

    pub(super) fn dismiss_directory(&self, thread: &str, turn: &str) -> Result<(), String> {
        let mut rows = self.1.lock().map_err(|_| "目录清单暂不可读取")?;
        if rows.iter().any(|row| row.thread == thread && row.turn == turn && row.accepted) {
            return Err("该批次已经确认，请回查原批次状态".into());
        }
        rows.retain(|row| row.thread != thread || row.turn != turn);
        Ok(())
    }
}

#[cfg(test)]
#[test]
fn directory_confirmation_is_bound_to_the_proposing_turn_and_can_be_dismissed() {
    let board = Board::default();
    board.remember_directory("thread", "turn", "project", "batch", "manifest").unwrap();
    assert!(board.directory("other-thread", "turn").unwrap().is_none());
    assert!(board.directory("thread", "old-turn").unwrap().is_none());
    let preview = board.directory("thread", "turn").unwrap().unwrap();
    assert_eq!((&*preview.project, &*preview.batch, &*preview.manifest), ("project", "batch", "manifest"));
    board.dismiss_directory("thread", "old-turn").unwrap();
    assert!(board.directory("thread", "turn").unwrap().is_some());
    board.dismiss_directory("thread", "turn").unwrap();
    assert!(board.directory("thread", "turn").unwrap().is_none());
    assert!(board.accept_directory(&preview, &|| panic!("取消后不能提交")).is_err());
    board.remember_directory("thread", "new-turn", "project", "batch", "manifest").unwrap();
    let preview = board.directory("thread", "new-turn").unwrap().unwrap();
    board.accept_directory(&preview, &|| Ok(())).unwrap();
    assert!(board.dismiss_directory("thread", "new-turn").is_err());
    assert!(board.accept_directory(&preview, &|| panic!("确认只能生效一次")).is_err());
}

struct Draft {
    id: String,
    project: String,
    thread: String,
    cwd: PathBuf,
    directory: String,
    remote: String,
    account: Option<String>,
    source: Source,
    expires: Instant,
}
impl Draft {
    fn view(&self) -> Value {
        json!({"draftId":self.id,"sourcePath":self.source.path,"filename":self.source.name,
            "remoteDirectory":self.directory,"remotePath":self.remote,
            "size":self.source.size,"expectedAccountId":self.account})
    }
}

impl Board {
    fn keep(&self, draft: Draft) -> Result<Value, String> {
        let mut entries = self.0.lock().map_err(|_| "上传草稿状态暂不可读取")?;
        entries.retain(|entry| entry.expires > Instant::now());
        if let Some(existing) = entries.iter().find(|entry| {
            entry.project == draft.project
                && entry.thread == draft.thread
                && entry.cwd == draft.cwd
                && entry.source.path == draft.source.path
                && entry.source.identity == draft.source.identity
                && entry.source.modified == draft.source.modified
                && entry.source.md5 == draft.source.md5
                && entry.remote == draft.remote
                && entry.account == draft.account
        }) {
            return Ok(existing.view());
        }
        if entries.len() >= MAX_DRAFTS {
            return Err("当前有多份待确认的上传草稿，请先处理已有草稿".into());
        }
        let view = draft.view();
        entries.push(Arc::new(draft));
        Ok(view)
    }

    fn find(&self, project: &str, cwd: &Path, id: &str) -> Result<Arc<Draft>, String> {
        let mut rows = self.0.lock().map_err(|_| "上传草稿状态暂不可读取")?;
        rows.retain(|entry| entry.expires > Instant::now());
        rows.iter()
            .find(|entry| entry.id == id && entry.project == project && entry.cwd == cwd)
            .cloned()
            .ok_or_else(|| "上传草稿已失效或不属于当前商品工作区".into())
    }

    fn list(&self, project: &str, cwd: &Path) -> Result<Vec<Value>, String> {
        let mut rows = self.0.lock().map_err(|_| "上传草稿状态暂不可读取")?;
        rows.retain(|entry| entry.expires > Instant::now());
        Ok(rows
            .iter()
            .rev()
            .filter(|entry| entry.project == project && entry.cwd == cwd)
            .map(|entry| entry.view())
            .collect())
    }

    fn release_confirmed(&self, draft: &Draft, receipt: &Value) {
        if receipt["status"] == "uploaded" {
            if let Ok(mut entries) = self.0.lock() {
                entries.retain(|entry| entry.id != draft.id);
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::backend::products) struct Suggestion {
    source_path: String,
    remote_directory: String,
    expected_account_id: Option<String>,
    mode: Option<String>,
    #[serde(rename = "confirmed")]
    _legacy_confirmation: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::backend::products) struct Confirmation {
    project_id: String,
    draft_id: String,
    expected_account_id: String,
    confirmed: bool,
}

pub(in crate::backend::products) fn offer(
    backend: &Backend,
    thread: &str,
    project: &str,
    cwd: &Path,
    input: Suggestion,
    current: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    current()?;
    if !is_thread_id(thread)
        || input.mode.as_deref().is_some_and(|mode| mode != "single")
        || input
            .expected_account_id
            .as_deref()
            .is_some_and(|account| !valid_id(account))
    {
        return Err("商品会话仅可准备原账号的单文件上传草稿".into());
    }
    let directory = valid_remote(&input.remote_directory)?;
    let (registered, root) = project_directory(backend, project)?;
    if registered != cwd {
        return Err("原商品工作区已变化".into());
    }
    let (parent, name, path) = source_parent(cwd, &root, &input.source_path)?;
    if !valid_name(&name) {
        return Err("项目文件名不适用于网盘".into());
    }
    let remote = format!("{directory}/{name}");
    let source = Source::open(parent, name, path)?;
    current()?;
    product_scope(backend, project, cwd, &root)?;
    let value = backend.product_upload_drafts.keep(Draft {
        id: Uuid::new_v4().to_string(),
        project: project.into(),
        thread: thread.into(),
        cwd: cwd.into(),
        directory: directory.into(),
        remote,
        source,
        account: input.expected_account_id,
        expires: Instant::now() + EXPIRY,
    })?;
    Ok(json!({"status":"needs_user_confirmation","draft":value,
        "message":"上传草稿已准备。请在「商品管理 → 上传网盘文件」选择草稿，核对上传账号、原文件和目录后确认。"}))
}

pub(in crate::backend::products) fn list(
    backend: &Backend,
    project: &str,
) -> Result<Value, String> {
    let (cwd, root) = project_directory(backend, project)?;
    let items = backend.product_upload_drafts.list(project, &cwd)?;
    product_scope(backend, project, &cwd, &root)?;
    Ok(json!({"projectId":project,"drafts":items}))
}

pub(in crate::backend::products) fn approve(
    backend: &Backend,
    input: Confirmation,
) -> Result<Value, String> {
    if !input.confirmed || !is_thread_id(&input.draft_id) || !valid_id(&input.expected_account_id) {
        return Err("请明确确认本次上传草稿及网盘账号".into());
    }
    let (cwd, root) = project_directory(backend, &input.project_id)?;
    let draft = backend
        .product_upload_drafts
        .find(&input.project_id, &cwd, &input.draft_id)?;
    if draft
        .account
        .as_deref()
        .is_some_and(|account| account != input.expected_account_id)
    {
        return Err("原会话草稿的网盘账号与上传凭据账号不一致".into());
    }
    draft.source.check()?;
    let _lease = super::claim(backend, &draft.remote)?;
    let receipt = execute(
        backend,
        &input.project_id,
        &cwd,
        &root,
        &draft.source,
        &draft.remote,
        &input.expected_account_id,
    )?;
    backend
        .product_upload_drafts
        .release_confirmed(&draft, &receipt);
    Ok(receipt)
}

#[cfg(test)]
#[test]
fn product_upload_draft_preserves_scope_and_original_bytes() {
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let path = root.join("file.txt");
    std::fs::write(&path, "original content").unwrap();
    let folder = super::ambient(&root).unwrap();
    let source = Source::open(folder, "file.txt".into(), path.clone()).unwrap();
    let board = Board::default();
    let view = board
        .keep(Draft {
            id: "draft".into(),
            project: "project".into(),
            thread: "thread".into(),
            cwd: root.clone(),
            directory: "/apps/shop".into(),
            remote: "/apps/shop/file.txt".into(),
            account: Some("1234".into()),
            source,
            expires: Instant::now() + EXPIRY,
        })
        .unwrap();
    assert_eq!(view["remotePath"], "/apps/shop/file.txt");
    assert!(board.find("other", &root, "draft").is_err());
    assert!(board.find("project", &root.join("other"), "draft").is_err());
    assert_eq!(board.list("project", &root).unwrap().len(), 1);
    let draft = board.find("project", &root, "draft").unwrap();
    assert!(draft.source.check().is_ok());
    std::fs::write(path, "replacement").unwrap();
    assert!(draft.source.check().is_err());
    board.release_confirmed(&draft, &json!({"status":"unknown"}));
    assert!(board.find("project", &root, "draft").is_ok());
    board.release_confirmed(&draft, &json!({"status":"uploaded"}));
    assert!(board.find("project", &root, "draft").is_err());
}
