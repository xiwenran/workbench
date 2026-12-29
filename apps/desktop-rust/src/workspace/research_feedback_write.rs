use super::{
    array, current_directory, identify, import, key, read, record_write, Anchor, Dir, Workspace,
    DIRECTORY,
};
use crate::{
    file_identity::Identity,
    workspace::{projects::now, read_scoped_bytes as existing},
};
use cap_fs_ext::DirExt;
use serde_json::{json, Value};
use std::{collections::HashMap, error::Error, path::PathBuf};

const STATE: record_write::Record = record_write::Record {
    file: "state.json",
    stage: ".feedback-update",
    limit: u64::MAX - 1,
};

struct Store {
    root: Anchor,
    dir: Dir,
    path: PathBuf,
    identity: Identity,
}

impl Store {
    fn open(workspace: &Workspace, project: &str, create: bool) -> Result<Self, Box<dyn Error>> {
        let root = Anchor::for_business(workspace, "feedback", project)?;
        let expected = workspace.feedback_directory_inode(project)?;
        let path = root.path.join(DIRECTORY);
        let (dir, existing_identity) = match record_write::directory(&root.dir, DIRECTORY)? {
            Some(dir) => (dir, None),
            None if create && expected.is_none() => {
                root.check(workspace, project)?;
                let (dir, identity) = create_directory(&root)?;
                (dir, Some(identity))
            }
            None => return Err("运营反馈目录暂不可读取".into()),
        };
        let identity = identify(&dir.try_clone()?.into_std_file())?;
        if identity.device != root.identity.device
            || !current_directory(&path, &identity)
            || match &existing_identity {
                Some(created) => *created != identity,
                None => expected != Some(identity.inode),
            }
        {
            return Err("运营反馈目录与登记不符".into());
        }
        if existing_identity.is_some() {
            root.check(workspace, project)?;
            workspace.bind_created_feedback_directory(project, identity.inode)?;
        }
        let store = Self {
            root,
            dir,
            path,
            identity,
        };
        store.check(workspace, project)?;
        Ok(store)
    }

    fn check(&self, workspace: &Workspace, project: &str) -> Result<(), Box<dyn Error>> {
        self.root.check(workspace, project)?;
        if workspace.feedback_directory_inode(project)? != Some(self.identity.inode)
            || !current_directory(&self.path, &self.identity)
        {
            return Err("运营反馈目录已变化".into());
        }
        Ok(())
    }
}

fn create_directory(root: &Anchor) -> Result<(Dir, Identity), Box<dyn Error>> {
    let name = format!(".feedback-{}", uuid::Uuid::new_v4());
    root.dir.create_dir(&name)?;
    let staged = root.dir.open_dir_nofollow(&name)?;
    let identity = identify(&staged.try_clone()?.into_std_file())?;
    #[cfg(target_os = "macos")]
    crate::file_identity::rename_relative_noclobber_to(
        &root.dir,
        &root.dir,
        std::ffi::OsStr::new(&name),
        std::ffi::OsStr::new(DIRECTORY),
    )?;
    drop(staged);
    #[cfg(windows)]
    {
        use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt, OpenOptionsMaybeDirExt};
        use cap_std::fs::{OpenOptions, OpenOptionsExt};
        let mut options = OpenOptions::new();
        options
            .read(true)
            .follow(FollowSymlinks::No)
            .maybe_dir(true)
            .access_mode(0x8000_0000 | 0x0001_0000);
        let opened = root.dir.open_with(&name, &options)?.into_std();
        if !opened.metadata()?.is_dir() || identify(&opened)? != identity {
            return Err("运营反馈暂存目录在创建时已变化".into());
        }
        crate::file_identity::rename_open_noclobber(
            &opened,
            &root.dir,
            std::ffi::OsStr::new(DIRECTORY),
        )?;
    }
    let directory = root.dir.open_dir_nofollow(DIRECTORY)?;
    if identify(&directory.try_clone()?.into_std_file())? != identity
        || directory.entries()?.next().is_some()
    {
        return Err("运营反馈目录在创建后已变化".into());
    }
    Ok((directory, identity))
}

pub(super) fn read_recovery(dir: &Dir) -> Result<Option<Value>, Box<dyn Error>> {
    STATE
        .read(dir)?
        .map(|bytes| serde_json::from_slice(&bytes).map_err(Into::into))
        .transpose()
}

fn default_state() -> Value {
    json!({"version":1,"accounts":[],"publications":[],"snapshots":[],"imports":[]})
}

fn change(
    workspace: &Workspace,
    project: &str,
    create: bool,
    update: impl FnOnce(&mut Value, &Store) -> Result<(Value, bool), Box<dyn Error>>,
) -> Result<Value, Box<dyn Error>> {
    let _guard = workspace
        .settings_guard
        .lock()
        .map_err(|_| "运营反馈暂不可写")?;
    let store = Store::open(workspace, project, create)?;
    STATE.recover(&store.dir)?;
    let before = existing(&store.dir, STATE.file, STATE.limit)?;
    let mut state = match &before {
        Some(bytes) => serde_json::from_slice(bytes)?,
        None => default_state(),
    };
    validate(&state)?;
    let (response, changed) = update(&mut state, &store)?;
    if changed {
        STATE.save(
            &store.dir,
            before.as_deref(),
            &serde_json::to_vec_pretty(&state)?,
            || store.check(workspace, project),
        )?;
    }
    Ok(response)
}

fn validate(state: &Value) -> Result<(), Box<dyn Error>> {
    if state["version"] != 1
        || ["accounts", "publications", "snapshots", "imports"]
            .iter()
            .any(|key| !state[*key].is_array())
    {
        return Err("运营反馈记录格式无效".into());
    }
    let accounts: HashMap<_, _> = state["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|account| key(&account["id"]).map(|id| (id, account)))
        .collect();
    let works: HashMap<_, _> = state["publications"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|item| key(&item["id"]).map(|id| (id, item)))
        .collect();
    if accounts.len() != state["accounts"].as_array().unwrap().len()
        || works.len() != state["publications"].as_array().unwrap().len()
        || accounts
            .values()
            .any(|account| !matches!(account["platform"].as_str(), Some("xhs" | "douyin" | "x")))
        || works
            .values()
            .any(|item| !key(&item["accountId"]).is_some_and(|id| accounts.contains_key(id)))
        || state["snapshots"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| !key(&item["publicationId"]).is_some_and(|id| works.contains_key(id)))
    {
        return Err("运营反馈已有记录归属无效".into());
    }
    Ok(())
}

fn accounts(state: &Value) -> Result<&[Value], Box<dyn Error>> {
    state["accounts"]
        .as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| "运营反馈账号清单不可读取".into())
}

pub(crate) fn add_account(
    workspace: &Workspace,
    project: &str,
    request: &Value,
) -> Result<Value, Box<dyn Error>> {
    let name = import::bounded(&request["name"], "账号名称", 80)?;
    let external = import::bounded(&request["platformAccountId"], "平台账号编号", 150)?;
    let platform = request["platform"]
        .as_str()
        .filter(|value| matches!(*value, "xhs" | "douyin" | "x"))
        .ok_or("请选择账号平台")?;
    change(workspace, project, true, |state, _| {
        let saved = state["accounts"]
            .as_array_mut()
            .ok_or("运营反馈账号清单不可读取")?;
        if let Some(account) = saved.iter().find(|account| {
            account["platform"] == platform && account["platformAccountId"] == external
        }) {
            return Ok((account.clone(), false));
        }
        if saved.len() >= 100 {
            return Err("当前项目账号数量已达上限".into());
        }
        let account = json!({"id":uuid::Uuid::new_v4().to_string(),"name":name,"platform":platform,"platformAccountId":external,"createdAt":now()?});
        saved.push(account.clone());
        Ok((account, true))
    })
}

pub(crate) fn edit_metadata(
    workspace: &Workspace,
    project: &str,
    id: &str,
    input: &Value,
) -> Result<Value, Box<dyn Error>> {
    let topic = input
        .get("topic")
        .map(|value| {
            if value.as_str().is_some_and(|value| value.trim().is_empty()) {
                Ok("")
            } else {
                import::bounded(value, "作品选题", 100)
            }
        })
        .transpose()?;
    let published = input
        .get("publishedAt")
        .map(|value| {
            if value.is_null() {
                Ok(Value::Null)
            } else {
                import::time(import::bounded(value, "发布时间", 80)?, "发布时间").map(Value::from)
            }
        })
        .transpose()?;
    if topic.is_none() && published.is_none() {
        return Err("请填写需要更新的作品信息".into());
    }
    change(workspace, project, false, |state, _| {
        let item = state["publications"]
            .as_array_mut()
            .and_then(|rows| rows.iter_mut().find(|row| row["id"] == id))
            .ok_or("作品不属于当前反馈项目")?;
        let mut changed = false;
        if let Some(topic) = topic {
            if item["topic"] != topic {
                item["topic"] = json!(topic);
                changed = true;
            }
        }
        if let Some(published) = published {
            if item["publishedAt"] != published {
                item["publishedAt"] = published;
                changed = true;
            }
        }
        Ok((item.clone(), changed))
    })
}

pub(crate) struct Prepared {
    pub(crate) owner: String,
    account: String,
    account_fingerprint: (Value, Value),
    pub(crate) data: Value,
    pub(crate) duplicate: bool,
    pub(crate) remote: Option<RemoteEvidence>,
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct SourceAccount {
    pub(crate) id: String,
    pub(crate) platform: String,
    pub(crate) external: String,
    directory: (u64, u64),
}

impl SourceAccount {
    fn from_owner(owner: &Value, store: &Store) -> Result<Self, Box<dyn Error>> {
        Ok(Self {
            id: import::bounded(&owner["id"], "反馈账号", 150)?.to_owned(),
            platform: import::bounded(&owner["platform"], "账号平台", 16)?.to_owned(),
            external: import::bounded(&owner["platformAccountId"], "平台账号编号", 200)?.to_owned(),
            directory: (store.identity.device, store.identity.inode),
        })
    }
}

pub(crate) struct RemoteEvidence {
    pub(crate) account: SourceAccount,
    pub(crate) coverage: String,
    pub(crate) updates: HashMap<String, String>,
    pub(crate) source: RemoteSource,
}

#[derive(Clone, Eq, PartialEq)]
pub(crate) struct BitFeedbackBinding {
    pub(crate) key: String,
    pub(crate) scope: [u8; 32],
}

#[derive(Clone)]
pub(crate) enum RemoteSource {
    Yixiaoer([u8; 32]),
    BitBrowser(BitFeedbackBinding),
}

impl RemoteSource {
    pub(crate) fn kind(&self) -> &'static str {
        match self {
            Self::Yixiaoer(_) => "yixiaoer",
            Self::BitBrowser(_) => "bitbrowser",
        }
    }

    pub(crate) fn binding_key(&self) -> Option<&str> {
        match self {
            Self::Yixiaoer(_) => None,
            Self::BitBrowser(binding) => Some(&binding.key),
        }
    }
}

pub(crate) fn source_account(
    workspace: &Workspace,
    project: &str,
    id: &str,
) -> Result<SourceAccount, Box<dyn Error>> {
    selected_accounts(workspace, project, None, Some(id))?
        .pop()
        .ok_or_else(|| "账号不属于当前项目".into())
}

pub(crate) fn trend_accounts(
    workspace: &Workspace,
    project: &str,
    platform: &str,
    id: Option<&str>,
) -> Result<Vec<SourceAccount>, Box<dyn Error>> {
    selected_accounts(workspace, project, Some(platform), id)
}

fn selected_accounts(
    workspace: &Workspace,
    project: &str,
    platform: Option<&str>,
    id: Option<&str>,
) -> Result<Vec<SourceAccount>, Box<dyn Error>> {
    let _guard = workspace
        .settings_guard
        .lock()
        .map_err(|_| "运营反馈账号暂不可读取")?;
    let store = Store::open(workspace, project, false)?;
    let state = read(&store.dir)?.ok_or("请先登记运营反馈账号")?;
    validate(&state)?;
    let result = accounts(&state)?
        .iter()
        .filter(|owner| {
            platform.is_none_or(|platform| owner["platform"] == platform)
                && id.is_none_or(|id| owner["id"] == id)
        })
        .map(|owner| SourceAccount::from_owner(owner, &store))
        .collect::<Result<Vec<_>, _>>()?;
    if result.is_empty() {
        return Err("所选平台或账号不属于当前反馈项目".into());
    }
    store.check(workspace, project)?;
    Ok(result)
}

pub(crate) fn preview(
    workspace: &Workspace,
    project: &str,
    request: &Value,
) -> Result<Prepared, Box<dyn Error>> {
    let _guard = workspace
        .settings_guard
        .lock()
        .map_err(|_| "运营反馈暂不可读取")?;
    let store = Store::open(workspace, project, false)?;
    let state = read(&store.dir)?.ok_or("请先登记运营反馈账号")?;
    validate(&state)?;
    let id = import::bounded(&request["accountId"], "反馈账号", 150)?;
    let owner = accounts(&state)?
        .iter()
        .find(|account| account["id"] == id)
        .ok_or("账号不属于当前项目")?;
    let data = import::parse(
        request,
        owner["platform"].as_str().ok_or("账号平台不可读取")?,
    )?;
    ensure_works_owner(&state, owner, &data)?;
    let batch = batch(id, &data)?;
    let duplicate = state["imports"]
        .as_array()
        .is_some_and(|imports| imports.iter().any(|entry| entry == &batch));
    store.check(workspace, project)?;
    Ok(Prepared {
        owner: project.into(),
        account: id.into(),
        account_fingerprint: (
            owner["platform"].clone(),
            owner["platformAccountId"].clone(),
        ),
        data,
        duplicate,
        remote: None,
    })
}

fn batch(account: &str, data: &Value) -> Result<String, Box<dyn Error>> {
    let digest = data["digest"].as_str().ok_or("导入记录缺少摘要")?;
    Ok(format!("{account}:{digest}"))
}

fn ensure_works_owner(state: &Value, account: &Value, data: &Value) -> Result<(), Box<dyn Error>> {
    let other: std::collections::HashSet<_> = accounts(state)?
        .iter()
        .filter(|saved| saved["platform"] == account["platform"] && saved["id"] != account["id"])
        .filter_map(|saved| key(&saved["id"]))
        .collect();
    let ids: std::collections::HashSet<_> = data["rows"]
        .as_array()
        .ok_or("导入预览缺少作品")?
        .iter()
        .filter_map(|row| key(&row["platformPostId"]))
        .collect();
    if let Some(work) = state["publications"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|work| {
            key(&work["accountId"]).is_some_and(|id| other.contains(id))
                && key(&work["platformPostId"]).is_some_and(|id| ids.contains(id))
        })
    {
        return Err(format!(
            "作品 {} 已归属同平台的另一账号",
            work["platformPostId"].as_str().unwrap_or("")
        )
        .into());
    }
    Ok(())
}

pub(crate) fn confirm(
    workspace: &Workspace,
    project: &str,
    pending: &Prepared,
) -> Result<Value, Box<dyn Error>> {
    if pending.owner != project {
        return Err("导入预览不属于当前项目".into());
    }
    change(workspace, project, false, |state, store| {
        apply_import(state, store, pending, true)
    })
}

fn apply_import(
    state: &mut Value,
    store: &Store,
    pending: &Prepared,
    bind: bool,
) -> Result<(Value, bool), Box<dyn Error>> {
    let owner = accounts(state)?
        .iter()
        .find(|account| account["id"] == pending.account)
        .ok_or("运营反馈账号已变化")?;
    if (
        owner["platform"].clone(),
        owner["platformAccountId"].clone(),
    ) != pending.account_fingerprint
    {
        return Err("运营反馈账号已变化，请重新预览".into());
    }
    let data = &pending.data;
    ensure_works_owner(state, owner, data)?;
    if let Some(remote) = &pending.remote {
        if SourceAccount::from_owner(owner, store)? != remote.account {
            return Err("取数后的账号归属已变化，请重新取数".into());
        }
    }
    let receipt = batch(&pending.account, data)?;
    let mut imports = array(state, "imports")?;
    let mut plan_changed = false;
    if let Some(remote) = pending.remote.as_ref().filter(|_| bind) {
        plan_changed = bind_plan(state, &pending.account, data, &remote.source)?;
    }
    if imports.iter().any(|entry| entry == &receipt) {
        state["imports"] = Value::Array(imports);
        return Ok((json!({"duplicate":true,"imported":0}), plan_changed));
    }
    let mut publications = array(state, "publications")?;
    let mut snapshots = array(state, "snapshots")?;
    let mut ids: HashMap<String, String> = publications
        .iter()
        .filter(|item| item["accountId"] == pending.account)
        .filter_map(|item| {
            Some((
                key(&item["platformPostId"])?.to_owned(),
                key(&item["id"])?.to_owned(),
            ))
        })
        .collect();
    let rows = data["rows"].as_array().ok_or("导入预览缺少作品")?;
    let imported_at = now()?;
    for row in rows {
        let platform_id = key(&row["platformPostId"]).ok_or("作品编号不可读取")?;
        let publication = ids.entry(platform_id.to_owned()).or_insert_with(|| {
            let id = uuid::Uuid::new_v4().to_string();
            publications.push(json!({"id":id,"accountId":pending.account,"platformPostId":platform_id,
                "title":row["title"],"url":row["url"],"publishedAt":row["publishedAt"],"topic":"","createdAt":imported_at}));
            id
        });
        let mut source = json!({"kind":"file","fileName":data["fileName"],"digest":data["digest"]});
        if let Some(remote) = &pending.remote {
            source["kind"] = json!(remote.source.kind());
            source["coverage"] = json!(remote.coverage);
            if matches!(remote.source, RemoteSource::Yixiaoer(_)) {
                source["updatedAt"] = json!(remote.updates.get(platform_id));
            }
        }
        snapshots.push(json!({"id":uuid::Uuid::new_v4().to_string(),"publicationId":publication,
            "observedAt":data["observedAt"],"importedAt":imported_at,"basis":data["basis"],
            "periodStart":data["periodStart"],"periodEnd":data["periodEnd"],"metrics":row["metrics"],
            "source":source}));
    }
    imports.push(Value::from(receipt));
    state["imports"] = Value::Array(imports);
    state["publications"] = Value::Array(publications);
    state["snapshots"] = Value::Array(snapshots);
    Ok((json!({"duplicate":false,"imported":rows.len()}), true))
}

#[path = "research_feedback_schedule.rs"]
pub(crate) mod schedule;

fn bind_plan(
    state: &mut Value,
    account: &str,
    data: &Value,
    source: &RemoteSource,
) -> Result<bool, Box<dyn Error>> {
    if state.get("collectionPlans").is_none() {
        state["collectionPlans"] = json!([]);
    }
    let plans = state["collectionPlans"]
        .as_array_mut()
        .ok_or("运营反馈回收计划不可读取")?;
    let observed = &data["observedAt"];
    if let Some(previous) = plans.iter_mut().find(|plan| plan["accountId"] == account) {
        if previous["source"].as_str().unwrap_or("yixiaoer") == source.kind()
            && previous["bindingKey"].as_str() == source.binding_key()
            && previous["mapping"] == data["mapping"]
        {
            if super::timestamp(&previous["lastSuccessAt"])
                .zip(super::timestamp(observed))
                .is_some_and(|(previous, current)| previous >= current)
            {
                return Ok(false);
            }
            previous["lastSuccessAt"] = observed.clone();
            return Ok(true);
        }
        *previous = paused_plan(account, data, source);
    } else {
        plans.push(paused_plan(account, data, source));
    }
    Ok(true)
}

fn paused_plan(account: &str, data: &Value, source: &RemoteSource) -> Value {
    let mut plan = json!({"accountId":account,"enabled":false,"intervalHours":24,"mapping":data["mapping"],
        "nextRunAt":null,"lastAttemptAt":null,"lastSuccessAt":data["observedAt"],"state":"idle",
        "message":"已确认取数字段，可以设置定时回收。","source":source.kind()});
    if let Some(key) = source.binding_key() {
        plan["bindingKey"] = json!(key);
    }
    plan
}

#[cfg(test)]
#[test]
fn research_feedback_bitbrowser_plan_keeps_binding_pause_and_history() {
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let workspace = Workspace::new(
        crate::profile::safe_subdir(&root, "app").unwrap(),
        crate::profile::safe_subdir(&root, "projects").unwrap(),
    );
    let boot = workspace.bootstrap().unwrap();
    let project = boot["businessWorkspaces"]["feedback"]["id"]
        .as_str()
        .unwrap();
    let account = add_account(
        &workspace,
        project,
        &json!({"name":"隔离账号","platform":"xhs","platformAccountId":"a".repeat(24)}),
    )
    .unwrap();
    let id = account["id"].as_str().unwrap();
    let binding = BitFeedbackBinding {
        key: "b".repeat(64),
        scope: [1; 32],
    };
    let mut request = json!({"accountId":id,"fileName":"fixture.json","format":"json",
        "text":json!([{"postId":"c".repeat(24),"title":"隔离作品","likes":0}]).to_string(),
        "mapping":{"postId":"postId","title":"title","likes":"likes"},
        "observedAt":"2026-11-20T10:00:00Z","basis":"lifetime"});
    let evidence = |source| RemoteEvidence {
        account: source_account(&workspace, project, id).unwrap(),
        source,
        coverage: "隔离回收".into(),
        updates: HashMap::new(),
    };
    let mut first = preview(&workspace, project, &request).unwrap();
    first.remote = Some(evidence(RemoteSource::BitBrowser(binding.clone())));
    confirm(&workspace, project, &first).unwrap();
    let now = super::timestamp(&json!("2026-11-20T11:00:00Z")).unwrap();
    assert!(schedule::due(&workspace, project, now).unwrap().is_empty());
    schedule::set(&workspace, project, id, true, 6, now).unwrap();
    let due = now + time::Duration::hours(6);
    assert_eq!(schedule::due(&workspace, project, due).unwrap(), vec![id]);
    let claim = schedule::claim(&workspace, project, id, true, due).unwrap();
    assert_eq!(claim.binding_key.as_deref(), Some(binding.key.as_str()));
    request["observedAt"] = json!("2026-11-20T17:00:00Z");
    let mut batch = preview(&workspace, project, &request).unwrap();
    batch.remote = Some(evidence(RemoteSource::Yixiaoer([0; 32])));
    assert!(schedule::finish(
        &workspace,
        project,
        &claim,
        Some(&batch),
        "2026-11-20T17:00:00Z",
        "隔离回收"
    )
    .is_err());
    schedule::fail(&workspace, project, &claim, "账号绑定已变化", true).unwrap();
    let state = super::view(&workspace, project).unwrap();
    assert_eq!(state["collectionPlans"][0]["enabled"], false);
    assert!(state["collectionPlans"][0]["nextRunAt"].is_null());
    assert_eq!(state["snapshotCount"], 1);
    assert_eq!(
        state["publications"][0]["latest"]["source"]["kind"],
        "bitbrowser"
    );
    let claim = schedule::claim(&workspace, project, id, false, due).unwrap();
    batch.remote = Some(evidence(RemoteSource::BitBrowser(binding)));
    assert_eq!(
        schedule::finish(
            &workspace,
            project,
            &claim,
            Some(&batch),
            "2026-11-20T17:00:00Z",
            "隔离回收"
        )
        .unwrap()["imported"],
        1
    );
    let saved = super::view(&workspace, project).unwrap();
    assert_eq!(saved["snapshotCount"], 2);
    assert_eq!(saved["collectionPlans"][0]["enabled"], false);
}

#[cfg(test)]
#[test]
fn research_feedback_import_matches_legacy_digest_and_checks_owner() {
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let app = crate::profile::safe_subdir(&root, "app").unwrap();
    let projects = crate::profile::safe_subdir(&root, "projects").unwrap();
    let workspace = Workspace::new(app, projects);
    let boot = workspace.bootstrap().unwrap();
    let feedback = &boot["businessWorkspaces"]["feedback"];
    let project = feedback["id"].as_str().unwrap();
    let account = add_account(
        &workspace,
        project,
        &json!({"name":"测试账号","platform":"douyin","platformAccountId":"fixture"}),
    )
    .unwrap();
    let path = PathBuf::from(feedback["path"].as_str().unwrap())
        .join(DIRECTORY)
        .join("state.json");
    let initial = std::fs::read(&path).unwrap();
    let input = json!({"accountId":account["id"],"fileName":"fixture.csv","format":"csv",
        "text":"作品编号,标题,播放量\n123,测试作品,2万",
        "mapping":{"postId":"作品编号","title":"标题","views":"播放量"},
        "observedAt":"2026-11-19T20:00:00+08:00","basis":"lifetime"});
    let planned = preview(&workspace, project, &input).unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), initial);
    assert_eq!(
        planned.data["digest"],
        "05b81207904252ad014420d6c5d633c608c6b1fc62cb519a6e4c870ca4d98cd3"
    );
    assert_eq!(planned.data["rows"][0]["metrics"]["views"]["exact"], false);
    let unrelated = boot["businessWorkspaces"]["research"]["id"]
        .as_str()
        .unwrap();
    assert!(confirm(&workspace, unrelated, &planned).is_err());
    let competitor = add_account(
        &workspace,
        project,
        &json!({"name":"另一个账号","platform":"douyin","platformAccountId":"other"}),
    )
    .unwrap();
    let mut competing = input;
    competing["accountId"] = competitor["id"].clone();
    let competing_preview = preview(&workspace, project, &competing).unwrap();
    assert_eq!(
        confirm(&workspace, project, &planned).unwrap()["imported"],
        1
    );
    assert!(confirm(&workspace, project, &competing_preview).is_err());
    assert!(preview(&workspace, project, &competing).is_err());
    assert_eq!(
        confirm(&workspace, project, &planned).unwrap()["duplicate"],
        true
    );
    let result = super::view(&workspace, project).unwrap();
    assert_eq!(result["snapshotCount"], 1);
    assert_eq!(
        result["publications"][0]["latest"]["metrics"]["views"]["value"],
        20_000
    );
    let publication = result["publications"][0]["id"].as_str().unwrap();
    assert!(edit_metadata(&workspace, unrelated, publication, &json!({"topic":"测试"})).is_err());
    edit_metadata(
        &workspace,
        project,
        publication,
        &json!({"topic":"课程","publishedAt":"2026-11-19T18:30:00+08:00"}),
    )
    .unwrap();
    let updated = super::view(&workspace, project).unwrap();
    assert_eq!(updated["publications"][0]["topic"], "课程");
    assert_eq!(updated["publications"][0]["analysis"]["publishHour"], "18");
    assert_eq!(updated["snapshotCount"], 1);
    let mut request = competing;
    request["accountId"] = account["id"].clone();
    request["observedAt"] = json!("2026-11-20T11:00:00Z");
    let mut remote = preview(&workspace, project, &request).unwrap();
    remote.remote = Some(RemoteEvidence {
        account: source_account(&workspace, project, account["id"].as_str().unwrap()).unwrap(),
        coverage: "1 页".into(),
        updates: HashMap::from([("123".into(), "2026-11-20T10:00:00Z".into())]),
        source: RemoteSource::Yixiaoer([0; 32]),
    });
    assert_eq!(
        confirm(&workspace, project, &remote).unwrap()["imported"],
        1
    );
    let online = super::view(&workspace, project).unwrap();
    assert_eq!(
        online["publications"][0]["latest"]["source"]["kind"],
        "yixiaoer"
    );
    assert_eq!(
        online["publications"][0]["latest"]["source"]["updatedAt"],
        "2026-11-20T10:00:00Z"
    );
    assert_eq!(online["collectionPlans"][0]["enabled"], false);
    let id = account["id"].as_str().unwrap();
    let clock = super::timestamp(&json!("2026-11-20T12:00:00Z")).unwrap();
    schedule::set(&workspace, project, id, true, 6, clock).unwrap();
    assert!(schedule::due(&workspace, project, clock)
        .unwrap()
        .is_empty());
    let due = clock + time::Duration::hours(6);
    assert_eq!(schedule::due(&workspace, project, due).unwrap(), vec![id]);
    let claimed = schedule::claim(&workspace, project, id, true, due).unwrap();
    assert!(schedule::claim(&workspace, project, id, false, due).is_err());
    assert_eq!(
        schedule::finish(
            &workspace,
            project,
            &claimed,
            None,
            "2026-11-20T18:00:00Z",
            "本次未返回作品"
        )
        .unwrap()["imported"],
        0
    );
    let collected = super::view(&workspace, project).unwrap();
    assert_eq!(collected["collectionPlans"][0]["state"], "success");
    let during = schedule::claim(&workspace, project, id, false, due).unwrap();
    schedule::set(&workspace, project, id, false, 6, due).unwrap();
    assert!(schedule::finish(
        &workspace,
        project,
        &during,
        None,
        "2026-11-20T18:30:00Z",
        "过期批次"
    )
    .is_err());
    let paused = super::view(&workspace, project).unwrap();
    assert_eq!(paused["collectionPlans"][0]["enabled"], false);
    assert_eq!(paused["snapshotCount"], 2);
}
