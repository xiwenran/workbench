use super::{
    current_directory, directory, identify, is_thread_id, web_url, Anchor, Dir, ErrorKind,
    Workspace,
};
use crate::workspace::{
    history::writes::{ensure_dir, existing},
    projects::now,
};
use serde_json::{json, Value};
use std::{error::Error, path::Path};
use tauri::Url;

const FILE: &str = "accounts.json";
const LIMIT: u64 = 512_000;
const XHS_SHORT: &[&str] = &["xhslink.cn", "xhslink.com"];
const DOUYIN_SHORT: &[&str] = &["v.douyin.com"];
const XHS_HOSTS: &[&str] = &[
    "www.xiaohongshu.com",
    "xiaohongshu.com",
    "xhslink.cn",
    "xhslink.com",
];
const DOUYIN_HOSTS: &[&str] = &["www.douyin.com", "www.iesdouyin.com", "v.douyin.com"];

const ACCOUNTS: super::record_write::Record = super::record_write::Record {
    file: FILE,
    stage: ".accounts-update",
    limit: LIMIT,
};

pub(super) fn accounts(root: &Dir, project: &str) -> Result<Value, Box<dyn Error>> {
    let dir = match directory(root, Path::new("research")) {
        Ok(dir) => dir,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(json!([])),
        Err(error) => return Err(error.into()),
    };
    let bytes = ACCOUNTS.read(&dir)?;
    let rows = parse_book(bytes.as_deref(), project)?;
    Ok(json!(rows
        .iter()
        .map(public_account)
        .collect::<Result<Vec<_>, _>>()?))
}

fn parse_book(bytes: Option<&[u8]>, project: &str) -> Result<Vec<Value>, Box<dyn Error>> {
    let Some(bytes) = bytes else {
        return Ok(Vec::new());
    };
    let rows: Vec<Value> = serde_json::from_slice(bytes)?;
    if rows.iter().any(|row| {
        row["projectId"] != project
            || !row["id"].as_str().is_some_and(is_thread_id)
            || !matches!(row["platform"].as_str(), Some("xhs" | "douyin"))
            || !row["name"].is_string()
            || web_url(&row["url"]).is_none()
    }) {
        return Err("账号库格式或归属无效".into());
    }
    Ok(rows)
}

fn public_account(row: &Value) -> Result<Value, Box<dyn Error>> {
    let url = Url::parse(row["url"].as_str().ok_or("账号主页无法读取")?)?;
    let platform = row["platform"].as_str().ok_or("账号平台无效")?;
    let visible = profile(platform, &url)
        .map(|url| url.to_string())
        .ok()
        .or_else(|| web_url(&row["url"]))
        .ok_or("账号主页无法读取")?;
    Ok(
        json!({"id":row["id"],"projectId":row["projectId"],"name":row["name"],
        "platform":row["platform"],"url":visible,"createdAt":row["createdAt"]}),
    )
}

fn secure(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none()
}

fn profile(platform: &str, url: &Url) -> Result<Url, String> {
    if !secure(url) {
        return Err("请选择平台官方的 HTTPS 主页链接".into());
    }
    let path = url.path().strip_suffix('/').unwrap_or(url.path());
    match (platform, url.host_str()) {
        ("xhs", Some("www.xiaohongshu.com" | "xiaohongshu.com")) => {
            path.strip_prefix("/user/profile/")
                .filter(|id| id.len() == 24 && id.bytes().all(|byte| byte.is_ascii_hexdigit()))
                .ok_or("该链接不是小红书账号主页")?;
            let mut canonical = url.clone();
            canonical.set_path(path);
            canonical.set_query(None);
            canonical.set_fragment(None);
            Ok(canonical)
        }
        ("douyin", Some("www.douyin.com" | "www.iesdouyin.com")) => {
            let id = path
                .strip_prefix("/share/user/")
                .or_else(|| path.strip_prefix("/user/"))
                .and_then(|id| {
                    id.strip_prefix("MS4wLjAB")
                        .filter(|suffix| {
                            !suffix.is_empty()
                                && suffix.bytes().all(|byte| {
                                    byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')
                                })
                        })
                        .map(|_| id)
                })
                .ok_or("该链接不是抖音账号主页")?;
            if url
                .query_pairs()
                .any(|(key, value)| key == "sec_uid" && value != id)
            {
                return Err("主页链接中的账号标识不一致".into());
            }
            Url::parse(&format!(
                "https://www.iesdouyin.com/share/user/{id}?sec_uid={id}"
            ))
            .map_err(|_| "抖音账号主页无法读取".into())
        }
        _ => Err("该链接不是所选平台的账号主页".into()),
    }
}

fn resolve_profile(
    platform: &str,
    input: &str,
    resolve: impl FnOnce(&Url, &[&str]) -> Result<Url, String>,
) -> Result<Url, String> {
    let at = input
        .find("https://")
        .ok_or("请粘贴账号主页链接或分享文字")?;
    let text = input[at..]
        .split(|ch: char| ch.is_whitespace() || matches!(ch, '<' | '>' | '"' | '「' | '」'))
        .next()
        .unwrap_or_default()
        .trim_end_matches(['。', '，', '！', '？', '；', '、', '）', ')']);
    let url = Url::parse(text).map_err(|_| "账号主页链接无效")?;
    if !secure(&url) {
        return Err("请选择平台官方的 HTTPS 主页链接".into());
    }
    let (short, allowed) = if platform == "xhs" {
        (XHS_SHORT, XHS_HOSTS)
    } else {
        (DOUYIN_SHORT, DOUYIN_HOSTS)
    };
    let url = if url.host_str().is_some_and(|host| short.contains(&host)) {
        resolve(&url, allowed)?
    } else {
        url
    };
    profile(platform, &url)
}

pub(crate) fn add_account(
    workspace: &Workspace,
    project: &str,
    input: &Value,
    resolve: impl FnOnce(&Url, &[&str]) -> Result<Url, String>,
) -> Result<Value, Box<dyn Error>> {
    let object = input
        .as_object()
        .filter(|object| {
            object.len() == 3
                && object
                    .keys()
                    .all(|key| matches!(key.as_str(), "name" | "platform" | "url"))
        })
        .ok_or("账号信息格式无效")?;
    let name = object["name"]
        .as_str()
        .map(str::trim)
        .filter(|name| !name.is_empty() && name.encode_utf16().count() <= 80)
        .ok_or("请输入 80 字符以内的账号名称")?;
    let platform = object["platform"]
        .as_str()
        .filter(|value| matches!(*value, "xhs" | "douyin"))
        .ok_or("请选择小红书或抖音")?;
    let share = object["url"]
        .as_str()
        .filter(|url| !url.trim().is_empty() && url.encode_utf16().count() <= 8000)
        .ok_or("请输入账号主页链接或分享文字")?;
    let root = Anchor::open(workspace, project)?;
    let url = resolve_profile(platform, share, resolve)?;
    let account_id = |url: &Url| {
        url.path()
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .map(str::to_owned)
    };
    let wanted = account_id(&url).ok_or("账号编号无效")?;
    let _guard = workspace
        .settings_guard
        .lock()
        .map_err(|_| "账号库暂不可写")?;
    root.check(workspace, project)?;
    let dir = ensure_dir(&root.dir, "research")?;
    let identity = identify(&dir.try_clone()?.into_std_file())?;
    let check = || {
        if current_directory(&root.path.join("research"), &identity) {
            Ok(())
        } else {
            Err("账号库保存位置已变化，请刷新后重试")
        }
    };
    check()?;
    ACCOUNTS.recover(&dir)?;
    let previous = existing(&dir, FILE, LIMIT)?;
    let mut rows = parse_book(previous.as_deref(), project)?;
    if let Some(existing) = rows.iter().find(|row| {
        row["platform"] == platform
            && row["url"]
                .as_str()
                .and_then(|url| Url::parse(url).ok())
                .and_then(|url| account_id(&url))
                .as_deref()
                == Some(&wanted)
    }) {
        root.check(workspace, project)?;
        check()?;
        return public_account(existing);
    }
    if rows.len() >= 200 {
        return Err("当前项目最多保存 200 个账号".into());
    }
    let account = json!({"id":uuid::Uuid::new_v4().to_string(),"projectId":project,
        "name":name,"platform":platform,"url":url.as_str(),"createdAt":now()?});
    rows.push(account.clone());
    let bytes = serde_json::to_vec_pretty(&rows)?;
    if bytes.len() as u64 > LIMIT {
        return Err("账号库已超过可保存大小".into());
    }
    ACCOUNTS.save(&dir, previous.as_deref(), &bytes, || {
        root.check(workspace, project)?;
        check()?;
        Ok(())
    })?;
    Ok(account)
}

#[cfg(test)]
#[test]
fn research_account_registration_normalizes_and_reuses_original_rows() {
    let temp = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(temp.path()).unwrap();
    let app = crate::profile::safe_subdir(&root, "app").unwrap();
    let projects = crate::profile::safe_subdir(&root, "projects").unwrap();
    let workspace = Workspace::new(app, projects);
    let boot = workspace.bootstrap().unwrap();
    let project = &boot["businessWorkspaces"]["research"];
    let id = project["id"].as_str().unwrap();
    let other = boot["businessWorkspaces"]["products"]["id"]
        .as_str()
        .unwrap();
    let direct = |_: &Url, _: &[&str]| panic!("完整主页不应访问网络");
    let first = add_account(
        &workspace,
        id,
        &json!({"platform":"douyin","name":" 同行 ","url":
        "主页 https://www.douyin.com/user/MS4wLjABfixture_1。"}),
        direct,
    )
    .unwrap();
    assert_eq!(first["name"], "同行");
    assert_eq!(
        first["url"],
        "https://www.iesdouyin.com/share/user/MS4wLjABfixture_1?sec_uid=MS4wLjABfixture_1"
    );
    let file = Path::new(project["path"].as_str().unwrap()).join("research/accounts.json");
    let saved = std::fs::read(&file).unwrap();
    let repeated = add_account(
        &workspace,
        id,
        &json!({"platform":"douyin","name":"重复","url":
        "https://v.douyin.com/fixture/"}),
        |url, allowed| {
            assert_eq!(url.host_str(), Some("v.douyin.com"));
            assert!(allowed.contains(&"www.iesdouyin.com"));
            Ok(Url::parse(first["url"].as_str().unwrap()).unwrap())
        },
    )
    .unwrap();
    assert_eq!(repeated, first);
    assert_eq!(std::fs::read(&file).unwrap(), saved);
    let bad = json!({"platform":"douyin","name":"异常","url":
        "https://www.douyin.com/user/MS4wLjABfixture_1?sec_uid=other"});
    assert!(add_account(&workspace, id, &bad, direct).is_err());
    assert!(add_account(&workspace, other, &bad, direct).is_err());
    let xhs = json!({"platform":"xhs","name":"小红书","url":
        "https://www.xiaohongshu.com/user/profile/0123456789abcdef01234567/?share=sample"});
    let second = add_account(&workspace, id, &xhs, direct).unwrap();
    assert_eq!(
        second["url"],
        "https://www.xiaohongshu.com/user/profile/0123456789abcdef01234567"
    );
    let rows = super::read(&workspace, id, super::Read::Accounts).unwrap();
    assert_eq!(rows, json!([first, second]));
}
