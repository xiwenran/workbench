#[cfg(feature = "desktop")]
use super::{netdisk, product_scope, project_directory, Backend};
#[cfg(not(feature = "desktop"))]
use super::netdisk;
#[cfg(any(feature = "desktop", test))]
use crate::backend::publishing::persist_account_slot;
use crate::backend::publishing::{account_slot, read_settings_root};
use cap_std::fs::Dir;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
#[cfg(feature = "desktop")]
use std::sync::atomic::Ordering;
use std::path::Path;
use url::Url;

const MCP: &str = "https://mcp-pan.baidu.com/sse";
const BAIDU_ENV_TOKEN_KEY: &str = "BAIDU_NETDISK_ACCESS_TOKEN";

pub(in crate::backend) fn parse_baidu_token_input(raw: &str) -> Result<String, String> {
    let mut token = raw.trim().to_owned();
    if token.is_empty() {
        return Err("环境变量 BAIDU_NETDISK_ACCESS_TOKEN 不能为空".into());
    }
    if token.contains("://") {
        let parsed = Url::parse(&token)
            .map_err(|_| "环境变量 BAIDU_NETDISK_ACCESS_TOKEN 仅接受百度官方回调网址或纯 Token")?;
        if parsed.scheme() != "https"
            || parsed.host_str() != Some("openapi.baidu.com")
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            return Err("环境变量 BAIDU_NETDISK_ACCESS_TOKEN 仅接受百度官方回调网址或纯 Token".into());
        }
        let param_source = parsed.fragment().or_else(|| parsed.query()).unwrap_or("");
        let helper = Url::parse(&format!("https://openapi.baidu.com/?{param_source}"))
            .map_err(|_| "百度回调网址缺少有效 access_token 参数")?;
        let values: Vec<String> = helper
            .query_pairs()
            .filter(|(k, _)| k == "access_token")
            .map(|(_, v)| v.into_owned())
            .collect();
        if values.len() != 1 || values[0].is_empty() {
            return Err("百度回调网址缺少唯一有效的 access_token 参数".into());
        }
        token = values[0].clone();
    }
    if token.is_empty()
        || token.len() > 8192
        || token
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return Err("环境变量 BAIDU_NETDISK_ACCESS_TOKEN 格式无效".into());
    }
    Ok(token)
}

pub(in crate::backend) fn env_baidu_token() -> Result<Option<String>, String> {
    let Ok(raw) = std::env::var(BAIDU_ENV_TOKEN_KEY) else {
        return Ok(None);
    };
    if raw.trim().is_empty() {
        return Ok(None);
    }
    parse_baidu_token_input(&raw).map(Some)
}

fn verify_local_product_browser(address: &str) -> Result<(), String> {
    let url = Url::parse(address).map_err(|_| "本机比特接口地址无效")?;
    if !matches!(url.scheme(), "http" | "https")
        || !matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
    {
        return Err("仅允许连接本机回环地址的比特服务".into());
    }
    let port = url.port_or_known_default().ok_or("比特接口缺少有效端口")?;
    let host = match url.host_str() {
        Some("[::1]") => "::1",
        _ => "127.0.0.1",
    };
    let addr: std::net::SocketAddr = format!(
        "{}:{}",
        if host.contains(':') { format!("[{host}]") } else { host.to_owned() },
        port
    )
    .parse()
    .map_err(|_| "本机比特接口地址无效")?;
    std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_secs(2))
        .map(|_| ())
        .map_err(|_| "本机比特接口未响应".to_owned())
}
const FIELDS: &[(&str, &[&str])] = &[
    ("mcp", &["url"]),
    ("upload", &["clientId"]),
    ("qianfan", &["bitBrowserUrl", "windowId", "shopName"]),
    (
        "feishu",
        &["appId", "appToken", "productTableId", "skuTableId"],
    ),
];

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Slot {
    McpToken,
    BaiduAccessToken,
    FeishuAppSecret,
}
impl Slot {
    fn name(self) -> &'static str {
        match self {
            Self::McpToken => "productMcpToken",
            Self::BaiduAccessToken => "productBaiduAccessToken",
            Self::FeishuAppSecret => "productFeishuAppSecret",
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum Action {
    Read,
    Save { patch: Value, revision: String },
    SetSecret { slot: Slot, value: Option<String> },
    CheckBrowser { revision: String },
    CheckDrive { revision: String },
}

#[cfg(feature = "desktop")]
pub(in crate::backend) fn apply(
    backend: &Backend,
    project: &str,
    action: Action,
) -> Result<Value, String> {
    let (cwd, root) = project_directory(backend, project)?;
    let guard = || {
        if backend.closing.load(Ordering::Acquire) {
            return Err("工作台正在关闭".into());
        }
        product_scope(backend, project, &cwd, &root)
    };
    let revision_for = |config: &Value| version(config, &backend.credentials.session);
    let app = &backend.engine.app_data;
    let lock = backend
        .product_settings
        .lock()
        .map_err(|_| "商品设置暂不可用")?;
    guard()?;
    let (original, vault) = read_current(app)?;
    if let Action::CheckDrive { revision } = &action {
        if *revision != revision_for(&original) {
            return Err("商品设置已变化，请重新读取".into());
        }
        drop(lock);
        let profile = netdisk_profile(app)?;
        netdisk::query(backend, profile, "user_info", &json!({}), &guard)?;
        if revision_for(&read_current(app)?.0) != *revision {
            return Err("检查期间商品设置已变化，请重新读取".into());
        }
        return Ok(json!({"status":"connected","message":"百度网盘资料连接和账号查询已通过。"}));
    }
    if let Action::CheckBrowser { revision } = &action {
        if *revision != revision_for(&original) {
            return Err("商品设置已变化，请重新读取".into());
        }
        let address = original["qianfan"]["bitBrowserUrl"]
            .as_str()
            .unwrap_or_default();
        if address.is_empty() {
            return Ok(json!({"status":"unconfigured","message":"请先保存本机比特接口地址。"}));
        }
        drop(lock);
        let connected = verify_local_product_browser(address).is_ok();
        guard()?;
        if revision_for(&read_current(app)?.0) != *revision {
            return Err("检查期间商品设置已变化，请重新读取".into());
        }
        return Ok(if connected {
            json!({"status":"connected","message":"本机比特接口可连接。店铺和原窗口仍待核对。"})
        } else {
            json!({"status":"error","message":"本机比特接口未通过检查，请核对已保存的 HTTP 地址和端口。"})
        });
    }
    let vault = vault.as_ref().map(Option::as_ref);
    let secrets = read_secrets(vault);
    let result = match action {
        Action::Read => {
            let revision = revision_for(&original);
            public_view(original, secrets, vault.is_ok(), revision)
        }
        Action::Save { patch, revision } => {
            if revision_for(&original) != revision {
                return Err("商品设置已变化，请重新读取".into());
            }
            let mut saved = original;
            merge_fields(&mut saved, &patch)?;
            oppose_public_secret(&saved, &secrets)?;
            guard()?;
            backend
                .workspace
                .update_product_fields(|current| {
                    let observed = config(Some(current))?;
                    if revision_for(&observed) != revision {
                        return Err("商品设置已变化，请重新读取".into());
                    }
                    Ok(saved.clone())
                })
                .map_err(|error| error.to_string())?;
            let updated_revision = revision_for(&saved);
            drop(lock);
            netdisk::mcp_bridge::sync_and_reload(&backend.engine);
            public_view(saved, secrets, vault.is_ok(), updated_revision)
        }
        Action::SetSecret { slot, value } => {
            vault.map_err(|_| "本机凭据目录无法核对")?;
            validate_slot_update(&original, &secrets[slot as usize], value.as_deref())?;
            guard()?;
            persist_account_slot(app, slot.name(), value.as_deref())
                .map_err(|_| "商品凭据未能保存，请检查本机凭据目录")?;
            let (current, latest) = read_current(app)?;
            let revision = revision_for(&current);
            drop(lock);
            if matches!(slot, Slot::McpToken) {
                netdisk::mcp_bridge::sync_and_reload(&backend.engine);
            }
            public_view(
                current,
                read_secrets(latest.as_ref().map(Option::as_ref)),
                latest.is_ok(),
                revision,
            )
        }
        Action::CheckBrowser { .. } | Action::CheckDrive { .. } => unreachable!(),
    };
    guard()?;
    Ok(result)
}

fn config(value: Option<&Value>) -> Result<Value, String> {
    let mut result = json!({
        "mcp":{"url":MCP}, "upload":{"clientId":""},
        "qianfan":{"bitBrowserUrl":"","windowId":"","shopName":""},
        "feishu":{"appId":"","appToken":"","productTableId":"","skuTableId":""}
    });
    if let Some(value) = value {
        merge_fields(&mut result, value)?;
    }
    Ok(result)
}

fn merge_fields(target: &mut Value, patch: &Value) -> Result<(), String> {
    const INVALID: &str = "商品设置字段或取值无效";
    for (group, values) in patch.as_object().ok_or(INVALID)? {
        let (_, known) = FIELDS
            .iter()
            .find(|(name, _)| *name == group)
            .ok_or(INVALID)?;
        for (key, value) in values.as_object().ok_or(INVALID)? {
            let input = value
                .as_str()
                .filter(|_| known.contains(&key.as_str()))
                .ok_or(INVALID)?;
            if !valid_field(key, input) {
                return Err(INVALID.into());
            }
            target[group][key] = value.clone();
        }
    }
    Ok(())
}

fn valid_field(field: &str, value: &str) -> bool {
    let folded = value.to_ascii_lowercase();
    if value.chars().any(char::is_control)
        || folded.contains("bearer ")
        || folded.contains("access_token=")
        || folded.contains("client_secret=")
    {
        return false;
    }
    if matches!(field, "url" | "bitBrowserUrl") {
        return value.is_empty()
            || (value.encode_utf16().count() <= 2048
                && Url::parse(value).is_ok_and(|url| {
                    if !url.username().is_empty()
                        || url.password().is_some()
                        || url.query().is_some()
                        || url.fragment().is_some()
                    {
                        return false;
                    }
                    if field == "url" {
                        url.as_str() == MCP
                    } else {
                        matches!(url.scheme(), "http" | "https")
                            && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
                    }
                }));
    }
    value.encode_utf16().count() <= 256
        && !folded.contains("://")
        && !value.match_indices("sk-").any(|(index, _)| {
            value.as_bytes()[index + 3..]
                .iter()
                .take_while(|byte| byte.is_ascii_alphanumeric())
                .take(16)
                .count()
                == 16
        })
}

fn read_current(app: &Path) -> Result<(Value, Result<Option<Dir>, String>), String> {
    let (settings, vault) = read_settings_root(app)?;
    Ok((config(settings["integrations"].get("products"))?, vault))
}

pub(super) fn qianfan_binding(app: &Path) -> Result<[String; 3], String> {
    let (config, _) = read_current(app)?;
    let fields = &config["qianfan"];
    let extract = |name: &str| {
        fields[name]
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
            .ok_or("请先保存千帆的比特地址、窗口编号和店铺名称")
    };
    Ok([
        extract("bitBrowserUrl")?,
        extract("windowId")?,
        extract("shopName")?,
    ])
}

pub(in crate::backend) fn netdisk_profile(app: &Path) -> Result<netdisk::Profile, String> {
    if let Some(env_token) = env_baidu_token()? {
        return Ok(netdisk::Profile {
            url: MCP.to_owned(),
            secrets: [Some(env_token), None, None],
        });
    }
    let (config, vault) = read_current(app)?;
    let [token, upload, feishu] = read_secrets(vault.as_ref().map(Option::as_ref));
    let url = config["mcp"]["url"]
        .as_str()
        .and_then(|raw| Url::parse(raw).ok())
        .map(|url| url.to_string())
        .unwrap_or_default();
    Ok(netdisk::Profile {
        url,
        secrets: [token?, upload?, feishu?],
    })
}

pub(super) fn feishu_profile(app: &Path) -> Result<[String; 5], String> {
    let (config, vault) = read_current(app)?;
    let vault = vault?.ok_or("请先保存商品飞书应用密钥")?;
    let secret = account_slot(&vault, Slot::FeishuAppSecret.name())?
        .filter(|value| !value.is_empty())
        .ok_or("请先保存商品飞书应用密钥")?;
    let field = |name: &str| {
        config["feishu"][name]
            .as_str()
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
            .ok_or("请先关联飞书商品表和规格表")
    };
    Ok([field("appId")?, secret, field("appToken")?, field("productTableId")?, field("skuTableId")?])
}

fn version(config: &Value, session: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(config.to_string());
    hash.update(session);
    format!("{:x}", hash.finalize())
}

type Secrets = [Result<Option<String>, String>; 3];
fn read_secrets(vault: Result<Option<&Dir>, &String>) -> Secrets {
    [
        Slot::McpToken,
        Slot::BaiduAccessToken,
        Slot::FeishuAppSecret,
    ]
    .map(|slot| {
        vault
            .map_err(Clone::clone)?
            .map_or(Ok(None), |dir| account_slot(dir, slot.name()))
    })
}

fn config_contains(config: &Value, value: &str) -> bool {
    FIELDS.iter().any(|(group, keys)| {
        keys.iter().any(|key| {
            config[*group][*key]
                .as_str()
                .is_some_and(|field| field.contains(value))
        })
    })
}

fn oppose_public_secret(
    config: &Value,
    secrets: &[Result<Option<String>, String>],
) -> Result<(), String> {
    for candidate in secrets {
        if let Some(private) = candidate
            .as_ref()
            .map_err(|_| "先核对本机商品凭据，再保存公开设置")?
        {
            if config_contains(config, private) {
                return Err("连接字段不能包含已保存的凭据".into());
            }
        }
    }
    Ok(())
}

fn validate_slot_update(
    config: &Value,
    existing: &Result<Option<String>, String>,
    replacement: Option<&str>,
) -> Result<(), String> {
    // A legacy copy in public fields must be removed before retiring the
    // original value used to redact it on reads.
    oppose_public_secret(config, std::slice::from_ref(existing))
        .map_err(|_| "先核对并保存公开连接字段，再更换或清除这项凭据")?;
    if replacement.is_some_and(|input| {
        input.is_empty()
            || input.encode_utf16().count() > 8192
            || input.contains("://")
            || input
                .chars()
                .any(|ch| ch.is_whitespace() || ch.is_control())
            || config_contains(config, input)
    }) {
        return Err("凭据格式无效，或已出现在公开连接字段中".into());
    }
    Ok(())
}

fn public_view(mut config: Value, secrets: Secrets, vault_ok: bool, revision: String) -> Value {
    let state = |secret: &Result<Option<String>, String>| match secret {
        Ok(Some(_)) => "saved",
        Ok(None) => "absent",
        Err(_) => "unreadable",
    };
    // Legacy files edited outside the application may have copied a private
    // value into a public field. Mask it even on a read.
    for (group, keys) in FIELDS {
        for key in *keys {
            if !vault_ok
                || secrets.iter().any(|secret| match secret {
                    Ok(Some(private)) => config[*group][*key]
                        .as_str()
                        .is_some_and(|field| field.contains(private)),
                    Ok(None) => false,
                    Err(_) => true,
                })
            {
                config[*group][*key] = "".into();
            }
        }
    }
    config["mcp"]["tokenConfigured"] = secrets[0].as_ref().is_ok_and(Option::is_some).into();
    config["upload"]["accessTokenConfigured"] =
        secrets[1].as_ref().is_ok_and(Option::is_some).into();
    config["capabilities"] = json!({"secretStorage":vault_ok});
    config["entries"] = json!({
        "mcpToken":state(&secrets[0]),"baiduAccessToken":state(&secrets[1]),"feishuAppSecret":state(&secrets[2]),
    });
    config["revision"] = revision.into();
    config
}

#[cfg(test)]
#[test]
fn products_settings_keep_legacy_fields_and_credentials_separate() {
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let workspace = crate::workspace::Workspace::new(base.clone(), base.join("projects"));
    let mut original = config(None).unwrap();
    merge_fields(&mut original,&json!({"qianfan":{"bitBrowserUrl":"http://[::1]:54345/","shopName":"示例店"},"feishu":{"skuTableId":"tblExample"}})).unwrap();
    assert!(merge_fields(
        &mut original,
        &json!({"mcp":{"url":"https://mcp-pan.baidu.com/sse?access_token=no"}})
    )
    .is_err());
    assert!(merge_fields(
        &mut original,
        &json!({"qianfan":{"bitBrowserUrl":"http://192.0.2.3:54345/"}})
    )
    .is_err());
    assert!(merge_fields(&mut original, &json!({"mcp":{"token":"no"}})).is_err());
    workspace
        .update_product_fields(|_| Ok(original.clone()))
        .unwrap();
    assert_eq!(read_current(&base).unwrap().0, original);

    let slot = Slot::McpToken.name();
    let private_value = "fixture-product-private-value";
    persist_account_slot(&base, slot, Some(private_value)).unwrap();
    let (current, vault) = read_current(&base).unwrap();
    let secrets = read_secrets(vault.as_ref().map(Option::as_ref));
    let mut bad = original;
    bad["qianfan"]["shopName"] = private_value.into();
    assert!(oppose_public_secret(&bad, &secrets).is_err());
    assert!(validate_slot_update(&bad, &secrets[0], None).is_err());
    assert!(validate_slot_update(&bad, &secrets[0], Some("fixture-replacement")).is_err());
    assert!(validate_slot_update(&current, &secrets[0], None).is_ok());
    let public = public_view(bad, secrets, true, "fixture-revision".into());
    assert!(!public.to_string().contains(private_value));
    assert_eq!(public["mcp"]["tokenConfigured"], true);
    assert_eq!(current["qianfan"]["shopName"], "示例店");
    persist_account_slot(&base, slot, None).unwrap();
    let (_, vault) = read_current(&base).unwrap();
    assert_eq!(
        read_secrets(vault.as_ref().map(Option::as_ref))[0],
        Ok(None)
    );
}

#[cfg(test)]
#[test]
fn parse_baidu_token_input_accepts_plain_token_and_official_callback_url() {
    assert_eq!(
        parse_baidu_token_input("  plain-token-1234567890  ").unwrap(),
        "plain-token-1234567890"
    );
    assert_eq!(
        parse_baidu_token_input(
            "https://openapi.baidu.com/oauth/2.0/login_success#expires_in=2592000&access_token=cb-token-abc&scope=basic+netdisk"
        )
        .unwrap(),
        "cb-token-abc"
    );
    assert_eq!(
        parse_baidu_token_input("https://openapi.baidu.com/cb?access_token=query-token-xyz")
            .unwrap(),
        "query-token-xyz"
    );
    assert!(parse_baidu_token_input("https://evil.example.com/#access_token=stolen").is_err());
    assert!(parse_baidu_token_input("https://openapi.baidu.com/#expires_in=10").is_err());
    assert!(parse_baidu_token_input("token with space").is_err());
    assert!(parse_baidu_token_input("   ").is_err());
}
