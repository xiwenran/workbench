use super::{
    account_slot, ambient, credential, number, read_settings_root, transfer, valid_id, valid_name,
    wire, Drive, Payload, Source, Store, FILE_API,
};
use serde_json::{json, Value};
use std::{
    error::Error,
    ffi::OsString,
    path::{Path, PathBuf},
};
use url::Url;

fn valid_full_remote(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed == "/" {
        return Ok("/".into());
    }
    let trimmed = trimmed.trim_end_matches('/');
    if trimmed.len() <= 4096
        && trimmed
            .strip_prefix('/')
            .is_some_and(|rest| !rest.is_empty() && rest.split('/').all(valid_name))
    {
        Ok(trimmed.into())
    } else {
        Err("网盘目标目录须为以 / 开头的完整目录路径".into())
    }
}

fn allowed_file_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    valid_name(name)
        && !matches!(lower.as_str(), ".git" | ".ssh" | ".aws")
        && !lower.starts_with(".env")
        && !lower.contains("credentials")
        && !lower.contains("secrets")
}

fn ensure_remote_dir<F, G>(drive: &Drive<'_, F, G>, remote_dir: &str) -> Result<(), String>
where
    F: Fn(&Url, Payload<'_>) -> Result<Value, String>,
    G: Fn() -> Result<(), String>,
{
    if remote_dir == "/" {
        return Ok(());
    }
    let mut current = String::new();
    for segment in remote_dir.trim_start_matches('/').split('/') {
        current.push('/');
        current.push_str(segment);
        match drive.lookup(&current)? {
            Some(row) => {
                if number(&row["isdir"]) != Some(1) {
                    return Err(format!("网盘目标路径存在同名文件：{current}"));
                }
            }
            None => {
                let fields = [
                    ("path".into(), current.clone()),
                    ("isdir".into(), "1".into()),
                    ("size".into(), "0".into()),
                    ("rtype".into(), "0".into()),
                ];
                drive.call(FILE_API, &[("method", "create")], Payload::Form(&fields))?;
            }
        }
    }
    Ok(())
}

fn cli_token(app: &Path) -> Result<String, String> {
    if let Some(env_token) = super::super::settings::env_baidu_token()? {
        return Ok(env_token);
    }
    let (_, vault) = read_settings_root(app)?;
    let vault = vault
        .map_err(|_| "网盘上传授权目录不可核对")?
        .ok_or("请先设置环境变量 BAIDU_NETDISK_ACCESS_TOKEN（或保留本机历史网盘凭据）")?;
    if let Some(mcp_token) = account_slot(&vault, "productMcpToken")
        .map_err(|_| "网盘资料授权无法核对")?
        .filter(|value| {
            !value.is_empty()
                && value.len() <= 8192
                && !value
                    .chars()
                    .any(|ch| ch.is_whitespace() || ch.is_control())
        })
    {
        return Ok(mcp_token);
    }
    credential(app)
}

fn run_upload(
    app_data: &Path,
    local_file: &Path,
    remote_dir_raw: &str,
    expected_account: Option<&str>,
) -> Result<Value, String> {
    if !app_data.is_dir() {
        return Err("工作台应用数据目录不存在".into());
    }
    let remote_dir = valid_full_remote(remote_dir_raw)?;
    if let Some(expected) = expected_account {
        if !valid_id(expected) {
            return Err("预期网盘账号 ID 无效".into());
        }
    }
    let canonical = dunce::canonicalize(local_file).map_err(|_| "待上传本地文件不存在或无法访问")?;
    let meta = std::fs::metadata(&canonical).map_err(|_| "待上传本地文件状态无法读取")?;
    if !meta.is_file() {
        return Err("待上传路径须为普通文件".into());
    }
    let file_name = canonical
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| allowed_file_name(name))
        .ok_or("待上传文件名无效或受保护")?
        .to_owned();
    let parent_path = canonical.parent().ok_or("待上传文件缺少父目录")?;
    let parent_dir = ambient(parent_path)?;
    let source = Source::open_for(parent_dir, file_name.clone(), canonical, true)?;

    let token = cli_token(app_data)?;
    let remote_file = if remote_dir == "/" {
        format!("/{file_name}")
    } else {
        format!("{remote_dir}/{file_name}")
    };
    let store = Store::open(app_data, &remote_file)?;
    let drive = Drive {
        token: &token,
        wire: |url: &Url, body: Payload<'_>| wire::send(app_data, url, body),
        current: || {
            store.current()?;
            source.check()
        },
    };
    let account = drive.account()?;
    if let Some(expected) = expected_account {
        if account != expected {
            return Err(format!("网盘账号不匹配：当前 {account}，预期 {expected}"));
        }
    }
    ensure_remote_dir(&drive, &remote_dir)?;
    let receipt = transfer(&drive, &store, &source, "cli", &remote_file, &account, true)?;
    Ok(json!({
        "ok": true,
        "accountId": account,
        "remoteDir": remote_dir,
        "remotePath": receipt.remote_path,
        "fsId": receipt.fs_id,
        "size": receipt.size,
        "md5": receipt.md5,
        "status": receipt.status,
    }))
}

pub(crate) fn command(mut args: impl Iterator<Item = OsString>) -> Result<(), Box<dyn Error>> {
    let (Some(app_data), Some(local_file), Some(remote_dir)) =
        (args.next(), args.next(), args.next())
    else {
        return Err(
            "用法：--netdisk-upload <工作台应用数据目录> <本地文件路径> <网盘目标目录> [预期网盘账号ID]"
                .into(),
        );
    };
    let expected = args
        .next()
        .map(|val| val.into_string().map_err(|_| "预期网盘账号 ID 含无效字符"))
        .transpose()?;
    if args.next().is_some() {
        return Err("启动参数数量无效".into());
    }
    let remote_dir = remote_dir
        .into_string()
        .map_err(|_| "网盘目标目录含无效字符")?;
    let result = run_upload(
        &PathBuf::from(app_data),
        &PathBuf::from(local_file),
        &remote_dir,
        expected.as_deref(),
    )?;
    println!("{}", serde_json::to_string_pretty(&result)?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{allowed_file_name, valid_full_remote};

    #[test]
    fn remote_dir_validation_accepts_full_paths_and_rejects_relative() {
        assert_eq!(
            valid_full_remote("/初中会员资料/优质英语语法课件/标准选题库/EN-GR-028-定语从句/").unwrap(),
            "/初中会员资料/优质英语语法课件/标准选题库/EN-GR-028-定语从句"
        );
        assert_eq!(valid_full_remote("/").unwrap(), "/");
        assert!(valid_full_remote("relative/path").is_err());
        assert!(valid_full_remote("/a/../b").is_err());
    }

    #[test]
    fn protected_file_names_are_rejected() {
        assert!(allowed_file_name("害我挨骂的家长群消息.pptx"));
        assert!(!allowed_file_name(".env"));
        assert!(!allowed_file_name("my_credentials.json"));
        assert!(!allowed_file_name("secrets.txt"));
    }
}
