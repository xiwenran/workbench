use super::{connection, id, read_accounts, ProjectAnchor};
use crate::{
    backend::{
        error, json_response,
        publishing::{
            child,
            feishu::{get_yixiaoer, integration_state},
            optional_json,
        },
        Backend, Body,
    },
    conversations::is_thread_id,
    file_identity::identify,
};
use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, DirBuilder, OpenOptions};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Response, StatusCode};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    io::{ErrorKind, Write},
    sync::Arc,
};
use uuid::Uuid;

const AUTHORIZATION: &str = "authorization.json";
const MAPPINGS: &str = "account-mappings.json";
const PLATFORMS: [&str; 2] = ["xiaohongshu", "douyin"];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    project_id: String,
    platform: String,
    account_names: Vec<String>,
    expected_revision: Option<String>,
    expected_accounts: Option<std::collections::HashMap<String, String>>,
}

pub(in crate::backend) async fn update(backend: Arc<Backend>, body: Incoming) -> Response<Body> {
    let request = match Limited::new(body, 160 * 1024).collect().await {
        Ok(body) => match serde_json::from_slice::<Request>(&body.to_bytes()) {
            Ok(request) => request,
            Err(_) => return error(StatusCode::BAD_REQUEST, "账号授权参数无效"),
        },
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "账号授权参数过大"),
    };
    match tokio::task::spawn_blocking(move || apply(&backend, request)).await {
        Ok(Ok(data)) => json_response(StatusCode::OK, data),
        Ok(Err(message)) => error(StatusCode::BAD_REQUEST, &message),
        Err(_) => error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "账号授权保存未完成，请刷新核对",
        ),
    }
}

fn apply(backend: &Backend, request: Request) -> Result<Value, String> {
    let platform = request.platform.as_str();
    if !is_thread_id(&request.project_id)
        || !PLATFORMS.contains(&platform)
        || request.account_names.len() > 200
        || request.account_names.iter().any(|name| !valid_name(name))
    {
        return Err("账号授权清单无效".into());
    }
    if let Some(revision) = &request.expected_revision {
        if revision.len() != 64 || !revision.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err("账号授权版本无效，请刷新".into());
        }
    }
    if let Some(expected) = &request.expected_accounts {
        if expected
            .iter()
            .any(|(name, account)| !request.account_names.contains(name) || !id(account))
        {
            return Err("账号授权对应关系无效".into());
        }
    }
    let project = ProjectAnchor::open(backend, &request.project_id).map_err(|(_, error)| error)?;
    let names = distinct(&request.account_names);
    let active = (!names.is_empty())
        .then(|| connection(backend))
        .transpose()?;
    let current = || {
        if backend.closing.load(std::sync::atomic::Ordering::Acquire)
            || !project.current(backend, &request.project_id)
        {
            return Err("发布工作区已变化，请刷新后保存".into());
        }
        if let Some(active) = &active {
            if integration_state(backend)?.generation() != active.generation {
                return Err("蚁小二连接已变化，请刷新后保存".into());
            }
        }
        Ok(())
    };
    current()?;
    let accounts = active
        .as_ref()
        .map_or(Ok(Vec::new()), |active| read_accounts(active, get_yixiaoer))?;
    current()?;
    let directory = project.open_directory()?;
    let maps = map_accounts(
        platform,
        &names,
        &accounts,
        request.expected_accounts.as_ref(),
    )?;
    save(
        &directory,
        platform,
        &names,
        maps,
        request.expected_revision.as_deref(),
        current,
    )
}

fn distinct(names: &[String]) -> Vec<&str> {
    let mut seen = HashSet::new();
    names
        .iter()
        .map(String::as_str)
        .filter(|value| seen.insert(*value))
        .collect()
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.trim() == name
        && name.encode_utf16().count() <= 200
        && !name.chars().any(char::is_control)
        && !matches!(name, "__proto__" | "constructor" | "prototype")
}

fn map_accounts(
    platform: &str,
    names: &[&str],
    accounts: &[Value],
    expected: Option<&std::collections::HashMap<String, String>>,
) -> Result<Map<String, Value>, String> {
    let label = if platform == "xiaohongshu" {
        "小红书"
    } else {
        "抖音"
    };
    let mut result = Map::new();
    for name in names {
        let mut matches = accounts.iter().filter(|row| {
            (row["platformName"] == platform || row["platformName"] == label)
                && row["aliases"].as_array().is_some_and(|aliases| {
                    aliases.iter().any(|alias| alias.as_str() == Some(*name))
                })
        });
        let first = matches
            .next()
            .and_then(|row| row["id"].as_str())
            .filter(|value| id(value));
        let Some(account) = first.filter(|_| matches.next().is_none()) else {
            return Err(format!(
                "账号「{name}」的名称不存在或有歧义，请刷新账号清单"
            ));
        };
        if expected.is_some_and(|rows| rows.get(*name).map(String::as_str) != Some(account)) {
            return Err(format!("账号「{name}」的对应关系已变化，请刷新后核对"));
        }
        result.insert((*name).into(), json!(account));
    }
    Ok(result)
}

pub(in crate::backend::publishing) fn snapshot(project: &Dir) -> Result<(Value, String, Value), String> {
    let runtime = runtime_directory(project, false)?;
    let files = Files::read(runtime.as_ref())?;
    Ok((files.view(), files.revision(), files.bindings()))
}

struct Files {
    auth: Value,
    maps: Value,
}

impl Files {
    fn read(runtime: Option<&Dir>) -> Result<Self, String> {
        let auth = optional_json(runtime, AUTHORIZATION)?.unwrap_or_else(|| json!({}));
        let maps = optional_json(runtime, MAPPINGS)?.unwrap_or_else(|| json!({}));
        if !auth.is_object() || !maps.is_object() {
            return Err("旧发布账号授权或映射格式无效".into());
        }
        for key in PLATFORMS {
            if let Some(names) = auth.get(key) {
                let rows = names.as_array().ok_or("旧发布账号授权格式无效")?;
                let mut seen = HashSet::new();
                if rows.iter().any(|name| {
                    name.as_str().is_none_or(|name| {
                        name.trim().is_empty()
                            || name.chars().any(char::is_control)
                            || !seen.insert(name.trim())
                    })
                }) {
                    return Err("旧发布账号授权名称无效或重复".into());
                }
            }
        }
        if let Some(value) = maps.get("accountMapping") {
            let active = value.as_object().ok_or("旧发布账号映射格式无效")?;
            for key in PLATFORMS {
                if let Some(value) = active.get(key) {
                    let map = value.as_object().ok_or("旧发布账号映射格式无效")?;
                    if map
                        .values()
                        .any(|value| value.as_str().is_none_or(|value| !id(value)))
                    {
                        return Err("旧发布账号映射编号无效".into());
                    }
                }
            }
        }
        Ok(Self { auth, maps })
    }

    fn view(&self) -> Value {
        json!({
            "xiaohongshu":self.auth.get("xiaohongshu").cloned().unwrap_or_else(|| json!([])),
            "douyin":self.auth.get("douyin").cloned().unwrap_or_else(|| json!([])),
        })
    }

    fn revision(&self) -> String {
        format!(
            "{:x}",
            Sha256::digest(json!([self.auth, self.maps]).to_string().as_bytes())
        )
    }

    fn bindings(&self) -> Value {
        let selected = |platform: &str| -> Map<String, Value> {
            self.auth[platform]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|name| {
                    let name = name.as_str()?;
                    let id = self.maps["accountMapping"][platform].get(name)?.as_str()?;
                    Some((name.to_owned(), json!(id)))
                })
                .collect()
        };
        json!({"xiaohongshu":selected("xiaohongshu"),"douyin":selected("douyin")})
    }
}

fn save(
    project_dir: &Dir,
    platform: &str,
    names: &[&str],
    selected: Map<String, Value>,
    expected_revision: Option<&str>,
    current: impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    current()?;
    let runtime = runtime_directory(project_dir, true)?.ok_or("发布授权目录不存在")?;
    let handle = runtime
        .try_clone()
        .map_err(|_| "发布授权目录无法核对")?
        .into_std_file();
    let identity = identify(&handle).map_err(|_| "发布授权目录无法核对")?;
    let guard = || {
        current()?;
        let directory = runtime_directory(project_dir, false)?.ok_or("发布授权目录已变化")?;
        let observed = identify(&directory.into_std_file()).map_err(|_| "发布授权目录无法核对")?;
        if observed.device != identity.device || observed.inode != identity.inode {
            return Err("发布授权目录已变化，请刷新".into());
        }
        Ok(())
    };
    let mut lock_options = OpenOptions::new();
    lock_options
        .read(true)
        .write(true)
        .create(true)
        .follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        lock_options.mode(0o600).custom_flags(libc::O_NONBLOCK);
    }
    let lock = runtime
        .open_with(".account-authorization.lock", &lock_options)
        .map_err(|_| "无法锁定发布授权")?
        .into_std();
    if !lock.metadata().is_ok_and(|info| info.is_file())
        || !identify(&lock).is_ok_and(|info| info.links == 1)
    {
        return Err("发布授权锁无效".into());
    }
    lock.try_lock()
        .map_err(|_| "另一项授权修改正在进行，请刷新后重试")?;
    guard()?;
    let mut files = Files::read(Some(&runtime))?;
    if expected_revision.is_some_and(|expected| files.revision() != expected) {
        return Err("授权清单已变化，请刷新后重新核对".into());
    }
    let old = &files.maps["accountMapping"][platform];
    for name in files.auth[platform]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        if selected
            .get(name)
            .is_some_and(|target| old.get(name) != Some(target))
        {
            return Err(format!(
                "「{name}」的授权对应关系已变化，请先移除原授权再重新选择"
            ));
        }
    }
    replace(
        &runtime,
        &mut files,
        platform,
        names,
        selected,
        guard,
        replace_json,
    )?;
    let mut view = files.view();
    if expected_revision.is_some() {
        view["authorizationRevision"] = json!(files.revision());
        view["authorizationBindings"] = files.bindings();
    }
    Ok(view)
}

fn replace(
    runtime: &Dir,
    files: &mut Files,
    platform: &str,
    names: &[&str],
    selected: Map<String, Value>,
    guard: impl Fn() -> Result<(), String>,
    writer: impl Fn(&Dir, &str, &Value) -> Result<(), String>,
) -> Result<(), String> {
    let update = |files: &mut Files, name: &str, data: Value| -> Result<(), String> {
        guard()?;
        let latest = Files::read(Some(runtime))?;
        if latest.auth != files.auth || latest.maps != files.maps {
            return Err("授权清单或账号映射已变化，请刷新".into());
        }
        writer(runtime, name, &data)?;
        if name == AUTHORIZATION {
            files.auth = data;
        } else {
            files.maps = data;
        }
        Ok(())
    };
    let mut target_auth = files.auth.clone();
    target_auth[platform] = json!(names);
    let mut target_maps = files.maps.clone();
    let object = target_maps.as_object_mut().ok_or("授权映射格式无效")?;
    object
        .entry("yixiaoerAccountCache")
        .or_insert_with(|| json!({}));
    object.entry("accountMapping").or_insert_with(|| json!({}))[platform] =
        Value::Object(selected.clone());

    // Before changing the mapping, keep only authorizations whose target remains the same.
    let mut narrowed = files.auth.clone();
    let previous = files.auth[platform].as_array().into_iter().flatten();
    let old = &files.maps["accountMapping"][platform];
    let stable = previous
        .filter_map(Value::as_str)
        .filter(|name| {
            selected
                .get(*name)
                .is_some_and(|target| old.get(*name) == Some(target))
        })
        .collect::<Vec<_>>();
    if let Some(old_names) = files.auth[platform].as_array() {
        if old_names.len() != stable.len() {
            narrowed[platform] = json!(stable);
            update(files, AUTHORIZATION, narrowed)?;
        }
    }
    if files.maps != target_maps {
        update(files, MAPPINGS, target_maps)
            .map_err(|error| format!("{error}。请刷新核对当前有效授权"))?;
    }
    if files.auth != target_auth {
        update(files, AUTHORIZATION, target_auth)
            .map_err(|error| format!("{error}。请刷新核对当前有效授权"))?;
    }
    guard()
}

fn runtime_directory(project: &Dir, create: bool) -> Result<Option<Dir>, String> {
    let next = |parent: &Dir, name: &str| {
        if create {
            let mut builder = DirBuilder::new();
            #[cfg(unix)]
            {
                use cap_std::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            #[cfg(not(unix))]
            let _ = &mut builder;
            match parent.create_dir_with(name, &builder) {
                Ok(()) => (),
                Err(error) if error.kind() == ErrorKind::AlreadyExists => (),
                Err(_) => return Err("无法建立发布授权目录".into()),
            }
        }
        child(parent, name)
    };
    match next(project, ".zhifa")? {
        Some(zhifa) => next(&zhifa, "runtime"),
        None => Ok(None),
    }
}

fn replace_json(runtime: &Dir, name: &str, value: &Value) -> Result<(), String> {
    let temporary = format!(".authorization-{}.tmp", Uuid::new_v4());
    let mut options = OpenOptions::new();
    options
        .write(true)
        .create_new(true)
        .follow(FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = runtime
        .open_with(&temporary, &options)
        .map_err(|_| "无法创建授权暂存文件")?;
    let result = (|| -> Result<(), String> {
        serde_json::to_writer(&mut file, value).map_err(|_| "无法写入授权暂存文件")?;
        file.flush()
            .and_then(|_| file.sync_all())
            .map_err(|_| "无法写入授权暂存文件")?;
        runtime
            .rename(&temporary, runtime, name)
            .map_err(|_| "无法更新发布授权文件".to_owned())
    })();
    if result.is_err() {
        let _ = runtime.remove_file(&temporary);
    }
    result
}

#[cfg(test)]
#[test]
fn yixiaoer_authorization_preserves_other_platform_and_fails_closed_between_writes() {
    let root = tempfile::tempdir().unwrap();
    let directory = Dir::open_ambient_dir(root.path(), cap_std::ambient_authority()).unwrap();
    let runtime = runtime_directory(&directory, true).unwrap().unwrap();
    let auth = json!({"xiaohongshu":["稳定","换绑"],"douyin":["抖音已选"]});
    let maps = json!({
        "accountMapping":{"xiaohongshu":{"稳定":"stable-id","换绑":"previous-id"},"douyin":{"抖音已选":"douyin-id"}},
        "yixiaoerAccountCache":{"legacy":true}
    });
    replace_json(&runtime, AUTHORIZATION, &auth).unwrap();
    replace_json(&runtime, MAPPINGS, &maps).unwrap();
    let (_, version, _) = snapshot(&directory).unwrap();

    let accounts = vec![
        json!({"platformName":"小红书","id":"stable-id","aliases":["稳定"]}),
        json!({"platformName":"小红书","id":"new-id","aliases":["换绑"]}),
    ];
    let expected = std::collections::HashMap::from([("换绑".into(), "previous-id".into())]);
    assert!(
        map_accounts("xiaohongshu", &["换绑"], &accounts, Some(&expected))
            .unwrap_err()
            .contains("对应关系")
    );
    let mut duplicate = accounts.clone();
    duplicate.push(json!({"platformName":"小红书","id":"conflict","aliases":["换绑"]}));
    assert!(map_accounts("xiaohongshu", &["换绑"], &duplicate, None)
        .unwrap_err()
        .contains("歧义"));
    let expected = std::collections::HashMap::from([
        ("稳定".into(), "stable-id".into()),
        ("换绑".into(), "new-id".into()),
    ]);
    let selected =
        map_accounts("xiaohongshu", &["稳定", "换绑"], &accounts, Some(&expected)).unwrap();
    assert!(save(
        &directory,
        "xiaohongshu",
        &["稳定", "换绑"],
        selected.clone(),
        Some(&version),
        || Ok(())
    )
    .unwrap_err()
    .contains("先移除"));
    let mut files = Files::read(Some(&runtime)).unwrap();
    let writes = std::cell::Cell::new(0);
    let failed = replace(
        &runtime,
        &mut files,
        "xiaohongshu",
        &["稳定", "换绑"],
        selected.clone(),
        || Ok(()),
        |folder, name, data| {
            writes.set(writes.get() + 1);
            if writes.get() == 3 {
                return Err("fixture storage failure".into());
            }
            replace_json(folder, name, data)
        },
    );
    assert!(failed.is_err());
    let after = Files::read(Some(&runtime)).unwrap();
    assert_eq!(after.view()["xiaohongshu"], json!(["稳定"]));
    assert_eq!(
        after.maps["accountMapping"]["xiaohongshu"]["换绑"],
        "new-id"
    );
    assert_eq!(after.view()["douyin"], json!(["抖音已选"]));
    assert_eq!(after.maps["yixiaoerAccountCache"]["legacy"], true);
    assert!(save(
        &directory,
        "xiaohongshu",
        &["稳定", "换绑"],
        selected.clone(),
        Some(&version),
        || Ok(())
    )
    .unwrap_err()
    .contains("已变化"));
    let result = save(
        &directory,
        "xiaohongshu",
        &["稳定", "换绑"],
        selected,
        Some(&after.revision()),
        || Ok(()),
    )
    .unwrap();
    assert_eq!(result["xiaohongshu"], json!(["稳定", "换绑"]));
    assert_eq!(result["douyin"], json!(["抖音已选"]));
}
