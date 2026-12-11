use super::{project_directory, Backend};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

const MAX_DIGEST_BYTES: u64 = 16 * 1024 * 1024;
const CONFIG_RELATIVE: &str = "products/shop-ops-config.json";

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ShopOpsConfig {
    data_dir: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct DataDirInput {
    pub project_id: String,
    pub data_dir: Option<String>,
}

fn expand_tilde(raw: &str) -> PathBuf {
    if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
        if let Ok(home) = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")) {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(raw)
}

fn config_path(app: &Path) -> PathBuf {
    app.join(CONFIG_RELATIVE)
}

fn read_configured_dir(app: &Path) -> Option<String> {
    let raw = fs::read_to_string(config_path(app)).ok()?;
    let config: ShopOpsConfig = serde_json::from_str(&raw).ok()?;
    let dir = config.data_dir?.trim().to_string();
    (!dir.is_empty()).then_some(dir)
}

fn write_configured_dir(app: &Path, dir: Option<String>) -> Result<(), String> {
    let path = config_path(app);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|_| "无法创建店铺数据配置目录")?;
    }
    let config = ShopOpsConfig { data_dir: dir };
    let text = serde_json::to_string_pretty(&config).map_err(|_| "店铺数据配置编码失败")?;
    fs::write(&path, text).map_err(|_| "无法保存店铺数据目录配置")?;
    Ok(())
}

fn read_digest_file(data_dir: &Path) -> (Option<Value>, Option<String>) {
    let path = data_dir.join("digest").join("latest.json");
    let metadata = match fs::metadata(&path) {
        Ok(value) => value,
        Err(error) if error.kind() == ErrorKind::NotFound => return (None, None),
        Err(_) => return (None, Some("店铺摘要文件暂时无法访问。".into())),
    };
    if !metadata.is_file() {
        return (None, Some("店铺摘要路径不是有效文件。".into()));
    }
    if metadata.len() > MAX_DIGEST_BYTES {
        return (None, Some("店铺摘要文件超过大小上限，请重新生成摘要。".into()));
    }
    let raw = match fs::read_to_string(&path) {
        Ok(value) => value,
        Err(_) => return (None, Some("无法读取店铺摘要文件。".into())),
    };
    match serde_json::from_str::<Value>(&raw) {
        Ok(value) if value.is_object() => (Some(value), None),
        _ => (None, Some("店铺摘要文件格式无效，请重新聚合数据。".into())),
    }
}

pub(super) fn read(backend: &Backend, app: &Path, project_id: &str) -> Result<Value, String> {
    let (project_path, _) = project_directory(backend, project_id)?;
    let default_dir = project_path.join("店铺数据");
    let configured = read_configured_dir(app);
    let env_override = std::env::var("WORKBENCH_SHOP_OPS_DATA_DIR")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .or_else(|| {
            std::env::var("XHSBJ_SHOP_OPS_DATA_DIR")
                .ok()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
        });
    let active_dir = env_override
        .as_deref()
        .or(configured.as_deref())
        .map(expand_tilde)
        .unwrap_or_else(|| default_dir.clone());
    let (digest, digest_error) = read_digest_file(&active_dir);
    let digest_path = active_dir.join("digest").join("latest.json");
    Ok(json!({
        "dataDir": active_dir.to_string_lossy(),
        "defaultDataDir": default_dir.to_string_lossy(),
        "configuredDataDir": configured,
        "digestPath": digest_path.to_string_lossy(),
        "digest": digest,
        "digestError": digest_error,
    }))
}

pub(super) fn save_data_dir(
    backend: &Backend,
    app: &Path,
    input: DataDirInput,
) -> Result<Value, String> {
    let _ = project_directory(backend, &input.project_id)?;
    let cleaned = input
        .data_dir
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    match cleaned {
        None => write_configured_dir(app, None)?,
        Some(raw) => {
            if raw.contains('\0') {
                return Err("店铺数据目录路径包含非法字符".into());
            }
            let expanded = expand_tilde(&raw);
            if !expanded.is_absolute() {
                return Err("请填写完整的本地文件夹路径".into());
            }
            if !expanded.is_dir() {
                return Err("所选文件夹不存在，请检查路径后重试".into());
            }
            write_configured_dir(app, Some(expanded.to_string_lossy().into_owned()))?;
        }
    }
    read(backend, app, &input.project_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_valid_digest_and_handles_missing_gracefully() {
        let dir = tempfile::tempdir().unwrap();
        let (missing, err) = read_digest_file(dir.path());
        assert!(missing.is_none());
        assert!(err.is_none());

        let digest_dir = dir.path().join("digest");
        fs::create_dir_all(&digest_dir).unwrap();
        fs::write(
            digest_dir.join("latest.json"),
            r#"{"generated_at":"2026-12-09 12:00:00","orders":{},"datacenter":{}}"#,
        )
        .unwrap();
        let (loaded, err) = read_digest_file(dir.path());
        assert!(err.is_none());
        assert_eq!(
            loaded.unwrap()["generated_at"].as_str(),
            Some("2026-12-09 12:00:00")
        );
    }

    #[test]
    fn persists_and_clears_configured_data_dir() {
        let app = tempfile::tempdir().unwrap();
        assert_eq!(read_configured_dir(app.path()), None);
        write_configured_dir(app.path(), Some("/tmp/shop-data".into())).unwrap();
        assert_eq!(
            read_configured_dir(app.path()).as_deref(),
            Some("/tmp/shop-data")
        );
        write_configured_dir(app.path(), None).unwrap();
        assert_eq!(read_configured_dir(app.path()), None);
    }
}
