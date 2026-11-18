use super::{child, feishu::ProjectAnchor, optional_json, Backend};
use client::{safe_label, valid_id, Connection};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{atomic::Ordering, Mutex},
};

mod cdp;
mod client;
mod process;
mod window;

#[derive(Default)]
pub(in crate::backend) struct Settings {
    connections: Mutex<HashMap<String, Connection>>,
    windows: window::Registry,
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum Action {
    Read,
    Save {
        address: String,
        api_key: Option<String>,
        clear_key: bool,
        revision: u64,
    },
    ListWindows,
    CheckWindow {
        binding_id: String,
    },
    VerifyAccount {
        binding_id: String,
    },
}

pub(in crate::backend) fn apply(
    backend: &Backend,
    project: &str,
    action: Action,
) -> Result<Value, String> {
    let anchor = ProjectAnchor::open(backend, project).map_err(|(_, message)| message)?;
    let scope_current = || -> Result<(), String> {
        if backend.closing.load(Ordering::Acquire) || !anchor.current(backend, project) {
            return Err("原发布工作区已变化，请重新打开比特设置".into());
        }
        Ok(())
    };
    scope_current()?;
    let state = &backend.publishing_bitbrowser.connections;
    let known = || {
        state
            .lock()
            .map_err(|_| "比特连接设置暂不可用")
            .map(|current| current.get(project).cloned().unwrap_or_default())
    };
    let connection = known()?;

    if let Action::Save {
        address,
        api_key,
        clear_key,
        revision,
    } = action
    {
        let mut live = state.lock().map_err(|_| "比特连接设置暂不可用")?;
        scope_current()?;
        let current = live.get(project).cloned().unwrap_or_default();
        if revision != current.revision {
            return Err("比特连接设置已变化，请重新读取".into());
        }
        let next = current.with_settings(&address, api_key.as_deref(), clear_key)?;
        let response = view(&anchor, project, &next);
        live.insert(project.into(), next);
        return Ok(response);
    }
    let current = || -> Result<(), String> {
        scope_current()?;
        if known()?.revision != connection.revision {
            return Err("比特连接已更新，请重新核对".into());
        }
        Ok(())
    };
    let verify = matches!(&action, Action::VerifyAccount { .. });
    match action {
        Action::Read => Ok(view(&anchor, project, &connection)),
        Action::ListWindows => {
            let runtime = runtime()?;
            let profiles = runtime.block_on(async {
                current()?;
                connection.health().await?;
                connection.profiles(&current).await
            })?;
            current()?;
            Ok(json!({"windows":profiles}))
        }
        Action::CheckWindow { binding_id } | Action::VerifyAccount { binding_id } => {
            let before = bindings(&anchor, project)?;
            let original = original_binding(&before, &binding_id)?;
            let profile = original["profileId"]
                .as_str()
                .ok_or("比特绑定的窗口编号无效")?;
            let bound = || {
                current()?;
                if original_binding(&bindings(&anchor, project)?, &binding_id)? != original {
                    return Err("比特发布窗口绑定已变化，请重新核对".into());
                }
                Ok(())
            };
            let runtime = runtime()?;
            if verify {
                let account = original["accountId"].as_str().ok_or("原绑定缺少账号编号")?;
                let operation = backend
                    .publishing_bitbrowser
                    .windows
                    .take(&backend.engine.app_data, profile)?;
                let window = runtime.block_on(operation.acquire(&connection, &bound))?;
                cdp::verify_account(&window.endpoint, account, &bound)?;
                let requested = window.requested;
                let closed = runtime.block_on(operation.release(&connection, window, &bound))?;
                bound()?;
                let lifecycle = if closed {
                    "released"
                } else if requested {
                    "retained"
                } else {
                    "reused"
                };
                return Ok(
                    json!({"bindingId":binding_id,"state":"account_verified","windowLifecycle":lifecycle}),
                );
            }
            let endpoint = runtime.block_on(connection.opened_window(profile, &bound))?;
            bound()?;
            Ok(
                json!({"bindingId":binding_id,"state":if endpoint.is_some() {"ready"} else {"not_open"}}),
            )
        }
        Action::Save { .. } => unreachable!(),
    }
}

fn runtime() -> Result<tokio::runtime::Runtime, String> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| "比特本地查询暂不可用".into())
}

fn view(anchor: &ProjectAnchor, project: &str, connection: &Connection) -> Value {
    let mut result = json!({"address":connection.address(),"revision":connection.revision,
        "apiKeyConfigured":connection.key_configured()});
    match bindings(anchor, project) {
        Ok(items) => result["bindings"] = json!(items),
        Err(error) => result["bindingsError"] = json!(error),
    }
    result
}

fn bindings(anchor: &ProjectAnchor, project: &str) -> Result<Vec<Value>, String> {
    let root = anchor.open_directory()?;
    let folder = child(&root, ".publishing")?;
    let Some(raw) = optional_json(folder.as_ref(), "workspace.json")? else {
        return Ok(Vec::new());
    };
    parse_bindings(&raw, project, anchor.path())
}

fn parse_bindings(
    raw: &Value,
    project: &str,
    path: &std::path::Path,
) -> Result<Vec<Value>, String> {
    if raw["version"] != 1
        || raw["projectId"] != project
        || raw["projectRoot"].as_str().map(std::path::Path::new) != Some(path)
    {
        return Err("比特发布绑定的项目归属无法核对".into());
    }
    let rows = raw["bindings"].as_array().ok_or("比特发布绑定无法读取")?;
    let mut ids = std::collections::HashSet::new();
    let mut profiles = std::collections::HashSet::new();
    let mut accounts = std::collections::HashSet::new();
    let mut result = Vec::new();
    for row in rows {
        if row["channel"] != "bitbrowser" {
            continue;
        }
        let id = row["id"]
            .as_str()
            .filter(|id| valid_id(id))
            .ok_or("比特绑定编号无效")?;
        let profile = row["connectionId"]
            .as_str()
            .filter(|id| valid_id(id))
            .ok_or("比特绑定的窗口编号无效")?;
        let account = row["accountId"]
            .as_str()
            .filter(|id| valid_id(id))
            .ok_or("比特发布账号编号无效")?;
        let enabled = row["enabled"].as_bool().ok_or("比特发布绑定状态无效")?;
        let name = row["name"]
            .as_str()
            .filter(|name| safe_label(name))
            .ok_or("比特发布绑定名称无效")?;
        if row["platform"] != "xiaohongshu"
            || !ids.insert(id)
            || (enabled && (!profiles.insert(profile) || !accounts.insert(account)))
        {
            return Err("比特发布绑定的账号或窗口重复".into());
        }
        result.push(
            json!({"id":id,"name":name,"profileId":profile,"accountId":account,"enabled":enabled}),
        );
    }
    Ok(result)
}

fn original_binding<'a>(bindings: &'a [Value], binding_id: &str) -> Result<&'a Value, String> {
    if !valid_id(binding_id) {
        return Err("原比特发布绑定编号无效".into());
    }
    bindings
        .iter()
        .find(|item| item["id"] == binding_id && item["enabled"] == true)
        .ok_or_else(|| "未找到已启用的原比特发布绑定".into())
}

#[cfg(test)]
#[test]
fn bitbrowser_bindings_require_original_project_root_and_unique_accounts() {
    use std::path::Path;
    let root = Path::new("/fixture");
    let mut data = json!({"version":1,"projectId":"project-a","projectRoot":"/fixture","bindings":[
        {"id":"one","channel":"bitbrowser","platform":"xiaohongshu","connectionId":"original-window","name":"测试号",
            "accountId":"original-account","enabled":true,"extra":"fixture-private"},
        {"id":"two","channel":"yixiaoer","platform":"xiaohongshu","connectionId":"not-for-bitbrowser"}
    ]});
    let entries = parse_bindings(&data, "project-a", root).unwrap();
    assert_eq!(
        original_binding(&entries, "one").unwrap()["profileId"],
        "original-window"
    );
    assert!(original_binding(&entries, "two").is_err());
    assert!(!json!(entries).to_string().contains("fixture-private"));
    assert!(parse_bindings(&data, "different", root).is_err());
    data["bindings"][1] = data["bindings"][0].clone();
    data["bindings"][1]["id"] = json!("another");
    assert!(parse_bindings(&data, "project-a", root).is_err());
}
