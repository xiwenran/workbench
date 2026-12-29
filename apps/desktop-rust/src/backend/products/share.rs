#[cfg(feature = "desktop")]
use super::{
    ambient, directory_current, ensure_dir, netdisk, product_scope, project_directory,
    read_limited, settings, Backend,
};
#[cfg(not(feature = "desktop"))]
use super::{ambient, directory_current, ensure_dir, netdisk, read_limited};
use crate::backend::publishing::private_new_file;
use cap_std::fs::Dir;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
#[cfg(feature = "desktop")]
use std::sync::atomic::Ordering;
use std::{
    collections::{BTreeMap, HashSet},
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
};
use url::Url;

const MAX_RECORD: u64 = 2 * 1024 * 1024;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Plan {
    project: String,
    cwd: PathBuf,
    account: String,
    objects: Vec<Value>,
    ids: Vec<String>,
    pwd: String,
    period: u32,
    aliases: Vec<String>,
}
impl Plan {
    fn args(&self) -> Value {
        json!({"fsid_list":json!(self.ids).to_string(),"period":self.period,"pwd":self.pwd})
    }
    fn revision(&self) -> Result<String, String> {
        let data = serde_json::to_vec(self).map_err(|_| "原分享草稿无法核对")?;
        Ok(format!("{:x}", Sha256::digest(data)))
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    Planned,
    Submitting,
    Unknown,
    Responded,
    RetryAllowed,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    status: Status,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    plan: Option<Plan>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    checked_at: Option<String>,
}
impl Record {
    fn revision(&self) -> Result<String, String> {
        let plan = self.plan.as_ref().ok_or("原分享记录缺少待确认对象")?;
        let fields = serde_json::to_vec(&(plan.revision()?, self.status, &self.checked_at))
            .map_err(|_| "原分享记录无法核对")?;
        Ok(format!("{:x}", Sha256::digest(fields)))
    }
    fn view(&self, key: &str, profile: &netdisk::Profile) -> Result<Value, String> {
        let plan = self.plan.as_ref().ok_or("原分享记录缺少待确认对象")?;
        let result = self
            .result
            .as_ref()
            .and_then(|value| clean_link(value, &plan.pwd, Some(plan.period)));
        let status = if self.status == Status::Submitting
            || (self.status == Status::Responded && result.is_none())
        {
            Status::Unknown
        } else {
            self.status
        };
        let value = json!({"shareId":key,"accountId":plan.account,"objects":plan.objects,"period":plan.period,
            "extractCode":plan.pwd,"status":status,"result":result,"checkedAt":self.checked_at,
            "planRevision":self.revision()?});
        profile.hide_private(&value)?;
        Ok(value)
    }
}

struct Journal {
    path: PathBuf,
    dir: Dir,
}
impl Journal {
    fn open(app: &Path) -> Result<Self, String> {
        let root = ambient(app)?;
        directory_current(app, &root)?;
        let base = ensure_dir(&root, "product-workspace")?;
        let dir = ensure_dir(&base, "share-requests")?;
        let journal = Self {
            dir,
            path: app.join("product-workspace/share-requests"),
        };
        journal.current()?;
        Ok(journal)
    }
    fn current(&self) -> Result<(), String> {
        directory_current(&self.path, &self.dir)
    }
    fn read(&self, key: &str) -> Result<Option<Record>, String> {
        let name = file_name(key)?;
        self.current()?;
        match self.dir.symlink_metadata(&name) {
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Ok(_) => (),
            Err(_) => return Err("原分享回执无法读取".into()),
        }
        let record = serde_json::from_slice(&read_limited(&self.dir, &name, MAX_RECORD)?)
            .map_err(|_| "原分享回执无法核对")?;
        Ok(Some(record))
    }
    fn save(&self, key: &str, record: &Record) -> Result<(), String> {
        let name = file_name(key)?;
        self.current()?;
        let bytes = serde_json::to_vec(record).map_err(|_| "分享记录无法保存")?;
        if bytes.len() as u64 > MAX_RECORD {
            return Err("分享记录超出可保存范围".into());
        }
        let mut staged = tempfile::Builder::new()
            .prefix(".product-share-")
            .make_in(&self.path, private_new_file)
            .map_err(|_| "分享私有回执无法创建")?;
        staged
            .write_all(&bytes)
            .and_then(|_| staged.as_file().sync_all())
            .map_err(|_| "分享回执无法保存")?;
        let staged = staged.into_temp_path();
        self.current()?;
        self.dir
            .rename(
                staged.file_name().ok_or("分享暂存文件无效")?,
                &self.dir,
                &name,
            )
            .map_err(|_| "分享回执无法保存")?;
        #[cfg(unix)]
        self.dir
            .try_clone()
            .and_then(|dir| dir.into_std_file().sync_all())
            .map_err(|_| "分享回执目录无法同步")?;
        Ok(())
    }
    #[allow(dead_code)]
    fn prior(&self, keys: &[String]) -> Result<Option<(String, Record)>, String> {
        let mut found = None;
        for key in keys {
            if let Some(record) = self.read(key)? {
                if found.is_some() {
                    return Err("同一分享存在多条旧记录，请先核对".into());
                }
                found = Some((key.clone(), record));
            }
        }
        Ok(found)
    }

    fn summaries(
        &self,
        project: &str,
        cwd: &Path,
        profile: &netdisk::Profile,
    ) -> Result<Vec<Value>, String> {
        let mut keys = Vec::new();
        for entry in self.dir.entries().map_err(|_| "分享列表暂不可读取")? {
            let entry = entry.map_err(|_| "分享列表暂不可读取")?;
            let name = entry.file_name();
            let Some(key) = name
                .to_str()
                .and_then(|name| name.strip_suffix(".json"))
                .filter(|value| file_name(value).is_ok())
            else {
                continue;
            };
            let at = self
                .dir
                .symlink_metadata(&name)
                .and_then(|state| state.modified())
                .map_err(|_| "分享记录时间无法读取")?;
            keys.push((at, key.to_owned()));
        }
        keys.sort_unstable_by(|a, b| b.cmp(a));
        let mut summaries = Vec::new();
        for (_, key) in keys {
            let Some(record) = self.read(&key)? else {
                continue;
            };
            let Some(plan) = record
                .plan
                .as_ref()
                .filter(|plan| plan.project == project && plan.cwd == cwd)
            else {
                continue;
            };
            let value = json!({"shareId":key,"path":plan.objects.first().map(|row|&row["path"]),
                "count":plan.objects.len(),"status":record.status});
            profile.hide_private(&value)?;
            summaries.push(value);
            if summaries.len() == 30 {
                break;
            }
        }
        Ok(summaries)
    }
}

fn file_name(key: &str) -> Result<String, String> {
    if key.len() == 64
        && key
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        Ok(format!("{key}.json"))
    } else {
        Err("分享草稿编号无效".into())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[allow(dead_code)]
struct DraftInput {
    #[serde(rename = "fsid_list", alias = "fsidList")]
    fsid_list: String,
    period: Option<u32>,
    pwd: Option<String>,
    expected_account_id: Option<String>,
}

fn object_ids(source: &str) -> Result<Vec<String>, String> {
    if source.len() > 65536 {
        return Err("分享的网盘对象编号超出请求范围".into());
    }
    let values: Vec<Value> =
        serde_json::from_str(source).map_err(|_| "分享对象须使用网盘返回的编号数组")?;
    if values.is_empty() {
        return Err("请先选择需分享的网盘对象".into());
    }
    let mut seen = HashSet::new();
    values
        .into_iter()
        .map(|value| {
            let id = value
                .as_u64()
                .or_else(|| value.as_str().and_then(|value| value.parse::<u64>().ok()))
                .filter(|id| *id > 0 && seen.insert(*id))
                .ok_or("网盘对象编号无效或重复")?;
            Ok(id.to_string())
        })
        .collect()
}

fn legacy_key(
    project: &str,
    account: &str,
    request: &BTreeMap<&str, Value>,
) -> Result<String, String> {
    let normalized = serde_json::to_string(request).map_err(|_| "分享参数无法保存")?;
    Ok(format!(
        "{:x}",
        Sha256::digest(json!([project, format!("uk:{account}"), normalized]).to_string())
    ))
}

fn identities(
    project: &str,
    account: &str,
    input: &DraftInput,
    ids: &[String],
    period: u32,
    pwd: &str,
) -> Result<Vec<String>, String> {
    let canonical = json!(ids).to_string();
    let numeric = json!(ids
        .iter()
        .map(|id| id.parse::<u64>())
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "网盘对象编号无效")?)
    .to_string();
    let primary = BTreeMap::from([
        ("fsid_list", json!(canonical)),
        ("period", json!(period)),
        ("pwd", json!(pwd)),
    ]);
    let mut keys = vec![legacy_key(project, account, &primary)?];
    let alias = BTreeMap::from([
        ("fsid_list", json!(numeric)),
        ("period", json!(period)),
        ("pwd", json!(pwd)),
    ]);
    keys.push(legacy_key(project, account, &alias)?);
    let mut exact = BTreeMap::from([("fsid_list", json!(input.fsid_list))]);
    if let Some(period) = input.period {
        exact.insert("period", json!(period));
    }
    if let Some(pwd) = &input.pwd {
        exact.insert("pwd", json!(pwd));
    }
    keys.push(legacy_key(project, account, &exact)?);
    let mut unique = HashSet::new();
    keys.retain(|key| unique.insert(key.clone()));
    Ok(keys)
}

#[cfg(feature = "desktop")]
fn inspect(
    backend: &Backend,
    profile: &netdisk::Profile,
    ids: &[String],
    account: &str,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Vec<Value>, String> {
    let mut objects = Vec::new();
    for chunk in ids.chunks(10) {
        let result = netdisk::query(
            backend,
            profile.clone(),
            "file_meta",
            &json!({"fsids":chunk,"expectedAccountId":account}),
            guard,
        )?;
        let items = result["data"]["list"]
            .as_array()
            .filter(|rows| rows.len() == chunk.len())
            .ok_or("未取得全部已选网盘对象")?;
        for key in chunk {
            let row = items
                .iter()
                .find(|row| row["fs_id"] == *key)
                .ok_or("原网盘对象无法核对")?;
            let mut object = row.clone();
            if object["isdir"].is_null() {
                let kind = object_type(&object, |dir, page| {
                    netdisk::query(
                        backend,
                        profile.clone(),
                        "file_list",
                        &json!({"dir":dir,"page":page,"expectedAccountId":account}),
                        guard,
                    )
                })?;
                object["isdir"] = kind.into();
            }
            objects.push(object);
        }
    }
    Ok(objects)
}

fn object_type(
    object: &Value,
    list_directory: impl Fn(&str, u64) -> Result<Value, String>,
) -> Result<u64, String> {
    let path = object["path"].as_str().ok_or("网盘对象路径无法核对")?;
    let parent = path.rsplit_once('/').ok_or("网盘对象路径无法核对")?.0;
    let dir = if parent.is_empty() { "/" } else { parent };
    let mut pages = HashSet::new();
    for page in 1..=10000 {
        let result = list_directory(dir, page)?;
        let raw = &result["data"]["list"];
        let list = raw.as_array().ok_or("网盘目录无法核对")?;
        if let Some(item) = list
            .iter()
            .find(|item| item["fs_id"] == object["fs_id"] && item["path"] == path)
        {
            if let Some(kind @ 0..=1) = item["isdir"].as_u64() {
                return Ok(kind);
            }
            if object["category"] == 6 && (item["category"].is_null() || item["category"] == 6) {
                // file_list validates the account and the immediate parent of every returned path.
                let children = list_directory(path, 1)?;
                if children["data"]["list"].as_array().is_some_and(|rows| {
                    !rows.is_empty() && rows.iter().all(|child| child["fs_id"] != object["fs_id"])
                }) {
                    return Ok(1);
                }
            }
            return Err("网盘未给出明确的文件或目录类型".into());
        }
        if list.is_empty()
            || result["data"]["hasMore"] == false
            || !pages.insert(format!("{:x}", Sha256::digest(raw.to_string())))
        {
            break;
        }
    }
    Err("无法从原目录核对对象类型".into())
}

#[cfg(feature = "desktop")]
fn linked_account(
    backend: &Backend,
    profile: &netdisk::Profile,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<String, String> {
    netdisk::query(backend, profile.clone(), "user_info", &json!({}), guard)?["data"]["uk"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| "原网盘账号无法核对".into())
}

#[cfg(feature = "desktop")]
#[allow(dead_code)]
pub(super) fn offer(
    backend: &Backend,
    project: &str,
    cwd: &Path,
    args: &Value,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    let input: DraftInput = serde_json::from_value(args.clone()).map_err(|_| "分享草稿参数无效")?;
    let mut ids = object_ids(&input.fsid_list)?;
    ids.sort();
    let pwd = input.pwd.clone().unwrap_or_else(|| "6666".into());
    let period = input.period.unwrap_or(0);
    if !valid_code(&pwd) {
        return Err("分享提取码须为四位数字或小写字母".into());
    }
    let app = &backend.engine.app_data;
    let profile = settings::netdisk_profile(app)?;
    let account = linked_account(backend, &profile, guard)?;
    if input
        .expected_account_id
        .as_deref()
        .is_some_and(|expected| expected != account)
    {
        return Err("原网盘账号与本次分享不匹配".into());
    }
    let objects = inspect(backend, &profile, &ids, &account, guard)?;
    guard()?;
    let _lock = backend
        .product_sharing
        .lock()
        .map_err(|_| "网盘分享记录暂不可读")?;
    let journal = Journal::open(app)?;
    let aliases = identities(project, &account, &input, &ids, period, &pwd)?;
    let (key, mut record) = journal.prior(&aliases)?.unwrap_or_else(|| {
        (
            aliases[0].clone(),
            Record {
                status: Status::Planned,
                plan: None,
                result: None,
                note: None,
                checked_at: None,
            },
        )
    });
    if let Some(previous) = &record.plan {
        if previous.project != project
            || previous.cwd != cwd
            || previous.account != account
            || previous.ids != ids
            || previous.pwd != pwd
            || previous.period != period
            || previous.objects != objects
        {
            return Err("原网盘分享草稿已变化，请先核对原记录".into());
        }
    } else {
        let plan = Plan {
            project: project.into(),
            cwd: cwd.into(),
            account,
            objects,
            ids,
            pwd,
            period,
            aliases,
        };
        record.plan = Some(plan);
        guard()?;
        journal.save(&key, &record)?;
    }
    let mut view = record.view(&key, &profile)?;
    // The assistant can prepare and report state, but access to actual share
    // links and extraction codes goes through the product interface.
    view.as_object_mut()
        .expect("share view is object")
        .remove("result");
    view.as_object_mut()
        .expect("share view is object")
        .remove("extractCode");
    view["message"] = "分享记录已准备，请在商品管理的「网盘分享」打开原草稿核对并确认。".into();
    Ok(view)
}

fn valid_code(code: &str) -> bool {
    code.len() == 4
        && code
            .bytes()
            .all(|byte| byte.is_ascii_digit() || byte.is_ascii_lowercase())
}

pub(super) fn normalize_baidu_share_url(address: &str, pwd: &str) -> Option<String> {
    if pwd.len() != 4
        || !pwd.bytes().all(|b| b.is_ascii_alphanumeric())
        || address.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return None;
    }
    let authority = address
        .strip_prefix("https://")
        .and_then(|rest| rest.split(['/', '?', '#']).next());
    if authority != Some("pan.baidu.com") {
        return None;
    }
    let url = Url::parse(address).ok()?;
    if url.scheme() != "https"
        || url.host_str() != Some("pan.baidu.com")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let valid_id = |id: &str, max_len: usize| {
        !id.is_empty()
            && id.len() <= max_len
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    };
    if let Some(id) = url
        .path()
        .strip_prefix("/s/")
        .filter(|id| valid_id(id, 256))
    {
        let query: Vec<_> = url.query_pairs().collect();
        if query.len() > 1
            || query
                .first()
                .is_some_and(|(key, value)| key != "pwd" || value != pwd)
        {
            return None;
        }
        return Some(format!("https://pan.baidu.com/s/{id}?pwd={pwd}"));
    }
    if url.path() == "/netdisk/share" {
        let mut surl: Option<String> = None;
        let mut seen_pwd = false;
        for (key, value) in url.query_pairs() {
            match key.as_ref() {
                "surl" if surl.is_none() && valid_id(&value, 255) => surl = Some(value.into_owned()),
                "pwd" if !seen_pwd && value == pwd => seen_pwd = true,
                _ => return None,
            }
        }
        let surl = surl?;
        return Some(format!("https://pan.baidu.com/s/1{surl}?pwd={pwd}"));
    }
    None
}

fn period_matches(value: &Value, expected: u32) -> bool {
    value.as_u64() == Some(u64::from(expected))
        || value
            .as_str()
            .is_some_and(|text| text.parse::<u32>().ok() == Some(expected))
}

fn clean_link(value: &Value, pwd: &str, expected_period: Option<u32>) -> Option<Value> {
    if value.get("success") == Some(&Value::Bool(false))
        || ["errno", "error_code"]
            .iter()
            .any(|key| value.get(*key).is_some_and(|v| v.as_i64() != Some(0)))
    {
        return None;
    }
    let source = if value.get("data").is_some_and(Value::is_object) {
        &value["data"]
    } else {
        value
    };
    if let Some(expected) = expected_period {
        for holder in [value, source] {
            if let Some(period_value) = holder.get("period") {
                if !period_matches(period_value, expected) {
                    return None;
                }
            }
        }
    }
    let response_code = source
        .get("extractCode")
        .or_else(|| source.get("pwd"))
        .and_then(|v| {
            v.as_str()
                .map(str::to_owned)
                .or_else(|| v.as_u64().map(|n| n.to_string()))
        })?;
    if response_code != pwd || !valid_code(&response_code) {
        return None;
    }
    for candidate in ["url", "link", "short_url"] {
        let Some(address) = source[candidate].as_str() else {
            continue;
        };
        if let Some(normalized) = normalize_baidu_share_url(address, pwd) {
            return Some(json!({"url": normalized, "extractCode": pwd}));
        }
    }
    None
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(super) enum Action {
    List {
        project_id: String,
    },
    Read {
        project_id: String,
        share_id: String,
    },
    Approve {
        project_id: String,
        share_id: String,
        confirmed: bool,
        plan_revision: String,
    },
    Reconcile {
        project_id: String,
        share_id: String,
        confirmed: bool,
        plan_revision: String,
        outcome: String,
        note: String,
        url: Option<String>,
        extract_code: Option<String>,
    },
}

#[cfg(feature = "desktop")]
pub(super) fn handle(backend: &Backend, input: Action) -> Result<Value, String> {
    let (project, key) = match &input {
        Action::List { project_id } => (project_id, None),
        Action::Read {
            project_id,
            share_id,
        }
        | Action::Approve {
            project_id,
            share_id,
            ..
        }
        | Action::Reconcile {
            project_id,
            share_id,
            ..
        } => (project_id, Some(share_id)),
    };
    let (cwd, root) = project_directory(backend, project)?;
    let app = &backend.engine.app_data;
    let profile = settings::netdisk_profile(app)?;
    let _lock = backend
        .product_sharing
        .lock()
        .map_err(|_| "网盘分享记录暂不可读")?;
    let journal = Journal::open(app)?;
    let scope = || {
        if backend.closing.load(Ordering::Acquire) {
            return Err("工作台正在关闭".into());
        }
        product_scope(backend, project, &cwd, &root)?;
        journal.current()
    };
    scope()?;
    let Some(key) = key else {
        let summaries = journal.summaries(project, &cwd, &profile)?;
        scope()?;
        return Ok(json!({"projectId":project,"shares":summaries}));
    };
    let mut record = journal.read(key)?.ok_or("找不到原分享草稿")?;
    let plan = record.plan.clone().ok_or("原分享记录未绑定网盘对象")?;
    if plan.project != *project || plan.cwd != cwd || !plan.aliases.contains(key) {
        return Err("原分享草稿不属于当前商品工作区".into());
    }
    match &input {
        Action::Read { .. } => (),
        Action::Approve {
            confirmed: true,
            plan_revision,
            ..
        } => {
            if record.revision()? != *plan_revision {
                return Err("原分享草稿已变化，请重新读取".into());
            }
            if matches!(record.status, Status::Planned | Status::RetryAllowed) {
                for alias in plan.aliases.iter().filter(|alias| *alias != key) {
                    if journal.read(alias)?.is_some() {
                        return Err("当前分享已出现其他原回执，请先回查".into());
                    }
                }
                let live = inspect(backend, &profile, &plan.ids, &plan.account, &scope)?;
                if live != plan.objects {
                    return Err("网盘中的对象或类型已变化，请重新核对".into());
                }
                let params = plan.args();
                let mut marked = false;
                let issued =
                    netdisk::issue_share(backend, &profile, &plan.account, &params, &scope, || {
                        record.status = Status::Submitting;
                        record.result = None;
                        record.note = None;
                        journal.save(key, &record)?;
                        marked = true;
                        Ok(())
                    });
                if !marked {
                    issued?;
                    return Err("分享未取得持久提交记录".into());
                }
                scope()?;
                apply_result(&mut record, issued, &plan.pwd, plan.period);
                journal.save(key, &record)?;
            }
        }
        Action::Reconcile {
            confirmed: true,
            plan_revision,
            outcome,
            note,
            url,
            extract_code,
            ..
        } => {
            if record.revision()? != *plan_revision {
                return Err("原分享草稿已变化，请重新读取".into());
            }
            if linked_account(backend, &profile, &scope)? != plan.account {
                return Err("原分享账号已变化".into());
            }
            reconcile(
                &mut record,
                &plan,
                outcome,
                note,
                url.clone(),
                extract_code.clone(),
            )?;
            scope()?;
            journal.save(key, &record)?;
        }
        _ => return Err("请本人核对原网盘账号、资料和有效期后确认".into()),
    }
    scope()?;
    record.view(key, &profile)
}

fn apply_result(record: &mut Record, issued: Result<Value, String>, pwd: &str, period: u32) {
    let visible = issued
        .ok()
        .and_then(|value| clean_link(&value, pwd, Some(period)));
    record.status = if visible.is_some() {
        Status::Responded
    } else {
        Status::Unknown
    };
    record.result = visible;
}

fn reconcile(
    record: &mut Record,
    plan: &Plan,
    outcome: &str,
    note: &str,
    url: Option<String>,
    extract_code: Option<String>,
) -> Result<(), String> {
    if !matches!(record.status, Status::Unknown | Status::Submitting)
        && !(record.status == Status::Responded
            && record
                .result
                .as_ref()
                .and_then(|value| clean_link(value, &plan.pwd, Some(plan.period)))
                .is_none())
    {
        return Err("本分享没有需回查的未知提交".into());
    }
    let note = note.trim();
    if note.is_empty() || note.encode_utf16().count() > 512 || note.chars().any(char::is_control) {
        return Err("请填写可回查的依据，最多 512 字".into());
    }
    match outcome {
        "exists" => {
            let result = clean_link(&json!({"url":url,"extractCode":extract_code}), &plan.pwd, None)
                .ok_or("请填写与原记录提取码一致的百度网盘短链接")?;
            record.result = Some(result);
            record.status = Status::Responded;
        }
        "absent" if url.is_none() && extract_code.is_none() => {
            record.result = None;
            record.status = Status::RetryAllowed;
        }
        _ => return Err("请选择已核对存在或已核对未创建".into()),
    }
    record.note = Some(note.into());
    record.checked_at = Some(
        time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .map_err(|_| "回查时间无法保存")?,
    );
    Ok(())
}

#[cfg(test)]
#[test]
fn product_share_directory_requires_distinct_children_when_type_is_missing() {
    let object = json!({"fs_id":"123","path":"/课程/单课","category":6,"isdir":null});
    let child = json!({"fs_id":"456","path":"/课程/单课/课件.pptx"});
    let resolve = |object: &Value, children: Value| {
        object_type(object, |path, page| {
            assert_eq!(page, 1);
            match path {
                "/课程" => Ok(json!({"data":{"list":[object]}})),
                "/课程/单课" => Ok(json!({"data":{"list":children}})),
                _ => panic!("unexpected directory {path}"),
            }
        })
    };
    assert_eq!(resolve(&object, json!([child])).unwrap(), 1);
    assert!(resolve(&object, json!([])).is_err());
    assert!(resolve(&object, json!([object])).is_err());
    let file = json!({"fs_id":"123","path":"/课程/单课","category":4});
    assert!(resolve(&file, json!([child])).is_err());
}

#[cfg(test)]
#[test]
fn product_share_unknown_requires_matching_reconciliation_and_fresh_approval() {
    let fixture = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(fixture.path()).unwrap();
    let input = DraftInput {
        fsid_list: "[123]".into(),
        period: Some(0),
        pwd: Some("6666".into()),
        expected_account_id: None,
    };
    let ids = object_ids(&input.fsid_list).unwrap();
    let aliases = identities("project", "1234", &input, &ids, 0, "6666").unwrap();
    assert_eq!(aliases.len(), 2);
    let key = aliases[0].clone();
    let journal = Journal::open(&root).unwrap();
    let plan = Plan {
        project: "project".into(),
        cwd: root,
        account: "1234".into(),
        objects: vec![json!({"fs_id":"123","path":"/资料/课件","isdir":1})],
        ids,
        pwd: "6666".into(),
        period: 0,
        aliases,
    };
    let mut record = Record {
        status: Status::Submitting,
        plan: Some(plan.clone()),
        result: None,
        note: None,
        checked_at: None,
    };
    journal.save(&key, &record).unwrap();
    let submitting_revision = record.revision().unwrap();
    apply_result(&mut record, Err("fixture lost response".into()), "6666", 0);
    journal.save(&key, &record).unwrap();
    assert!(journal.read(&key).unwrap().unwrap().status == Status::Unknown);
    assert_ne!(submitting_revision, record.revision().unwrap());
    assert!(reconcile(
        &mut record,
        &plan,
        "exists",
        "verified",
        Some("https://pan.baidu.com/s/fixture?pwd=other".into()),
        Some("6666".into())
    )
    .is_err());
    reconcile(&mut record, &plan, "absent", "用户回查未创建", None, None).unwrap();
    assert!(record.status == Status::RetryAllowed && record.result.is_none());
    record.status = Status::Unknown;
    reconcile(
        &mut record,
        &plan,
        "exists",
        "用户已核对",
        Some("https://pan.baidu.com/s/fixture?pwd=6666".into()),
        Some("6666".into()),
    )
    .unwrap();
    assert_eq!(
        record.result.unwrap()["url"],
        "https://pan.baidu.com/s/fixture?pwd=6666"
    );
    assert!(record.status == Status::Responded);
}

#[cfg(test)]
#[test]
fn product_share_clean_link_normalizes_mcp_and_short_urls_with_autofill_pwd() {
    assert_eq!(
        clean_link(
            &json!({"link":"https://pan.baidu.com/netdisk/share?surl=AbC_123","short_url":"AbC_123","pwd":"6666"}),
            "6666",
            Some(0)
        ),
        Some(json!({"url":"https://pan.baidu.com/s/1AbC_123?pwd=6666","extractCode":"6666"}))
    );
    assert_eq!(
        clean_link(
            &json!({"link":"https://pan.baidu.com/s/1AbC_123","pwd":"6666"}),
            "6666",
            Some(0)
        ),
        Some(json!({"url":"https://pan.baidu.com/s/1AbC_123?pwd=6666","extractCode":"6666"}))
    );
    assert_eq!(
        clean_link(
            &json!({"errno":0,"data":{"link":"https://pan.baidu.com/netdisk/share?surl=AbC_123","pwd":6666,"period":0}}),
            "6666",
            Some(0)
        ),
        Some(json!({"url":"https://pan.baidu.com/s/1AbC_123?pwd=6666","extractCode":"6666"}))
    );
    assert!(clean_link(
        &json!({"errno":0,"data":{"link":"https://pan.baidu.com/netdisk/share?surl=AbC_123","pwd":"6666","period":7}}),
        "6666",
        Some(0)
    )
    .is_none());
    assert!(clean_link(
        &json!({"errno":13998,"data":{"link":"https://pan.baidu.com/netdisk/share?surl=AbC_123","pwd":"6666"}}),
        "6666",
        Some(0)
    )
    .is_none());
    assert!(clean_link(
        &json!({"link":"https://pan.baidu.com:443/netdisk/share?surl=AbC_123","pwd":"6666"}),
        "6666",
        Some(0)
    )
    .is_none());
    let long_surl = "a".repeat(256);
    assert!(clean_link(
        &json!({"link":format!("https://pan.baidu.com/netdisk/share?surl={long_surl}"),"pwd":"6666"}),
        "6666",
        Some(0)
    )
    .is_none());
    assert!(clean_link(
        &json!({"link":"https://pan.baidu.com/netdisk/share?surl=AbC_123&pwd=other","pwd":"6666"}),
        "6666",
        Some(0)
    )
    .is_none());
    assert!(clean_link(
        &json!({"link":"https://pan.baidu.com/netdisk/share?surl=AbC_123&from=extra","pwd":"6666"}),
        "6666",
        Some(0)
    )
    .is_none());
}
