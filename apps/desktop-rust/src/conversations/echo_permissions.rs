use serde_json::Value;
use std::{io::ErrorKind, path::Path};

pub(crate) fn native_config(home: &Path) -> Result<Option<Value>, String> {
    let bytes = match super::echo_rules::read_scoped(home, Path::new(".codex/config.toml"), 2 * 1024 * 1024) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("无法安全读取 Echo 使用的 Codex 权限配置".into()),
    };
    let text = std::str::from_utf8(&bytes).map_err(|_| "Echo 的 Codex 配置编码无效")?;
    let config: toml::Table = toml::from_str(text).map_err(|_| "Echo 的 Codex 配置格式无效")?;
    let mut overrides = serde_json::Map::new();
    for name in ["sandbox_mode", "approval_policy", "approvals_reviewer",
        "sandbox_workspace_write", "permissions", "default_permissions"] {
        if let Some(value) = config.get(name) {
            overrides.insert(name.into(), serde_json::to_value(value).map_err(|_| "Echo 的权限配置格式无效")?);
        }
    }
    Ok((!overrides.is_empty()).then_some(Value::Object(overrides)))
}

pub(super) fn allows_workspace_write(permissions: &Value) -> bool {
    matches!(permissions["sandbox_mode"].as_str(), Some("workspace-write" | "danger-full-access"))
}

pub(super) fn apply_to_thread(params: &mut Value, permissions: &Value) {
    let fields = params.as_object_mut().expect("native thread configuration");
    for name in ["sandbox", "approvalPolicy", "approvalsReviewer", "permissions"] {
        fields.remove(name);
    }
    let config = fields.entry("config").or_insert_with(|| serde_json::json!({}));
    if let (Some(config), Some(permissions)) = (config.as_object_mut(), permissions.as_object()) {
        config.extend(permissions.clone());
    }
}
