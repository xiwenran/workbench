#[cfg(feature = "desktop")]
use super::{settings, Backend};
use serde_json::{json, Value};
use std::collections::HashSet;

pub(crate) mod mcp_bridge;
#[cfg(feature = "desktop")]
mod read;
mod wire;
#[cfg(feature = "desktop")]
use read::Query;
#[cfg(feature = "desktop")]
#[allow(unused_imports)]
pub(super) use read::TOOLS;

const ORIGIN: &str = "https://mcp-pan.baidu.com";
const FAILURE: &str = "百度网盘连接或响应未通过核验，请检查已保存的设置与授权";
const ACCOUNT: &str = "user_info";
const FILES: &str = "file_list";
pub(super) const SHARE: &str = "file_sharelink_set";

#[derive(Clone, PartialEq, Eq)]
pub(in crate::backend) struct Profile {
    pub(super) url: String,
    pub(super) secrets: [Option<String>; 3],
}

impl Profile {
    pub(in crate::backend) fn token(&self) -> Result<&str, String> {
        if self.url != format!("{ORIGIN}/sse") {
            return Err("请先保存百度网盘官方资料连接地址".into());
        }
        self.secrets[0]
            .as_deref()
            .filter(|value| {
                !value.is_empty() && value.len() <= 8192 && !value.chars().any(char::is_control)
            })
            .ok_or_else(|| "请先设置环境变量 BAIDU_NETDISK_ACCESS_TOKEN（或保留本机历史网盘凭据）".into())
    }

    pub(super) fn hide_private(&self, output: &Value) -> Result<(), String> {
        fn contains(value: &Value, private: &str) -> bool {
            match value {
                Value::String(text) => text.contains(private),
                Value::Array(items) => items.iter().any(|item| contains(item, private)),
                Value::Object(fields) => fields
                    .iter()
                    .any(|(name, value)| name.contains(private) || contains(value, private)),
                _ => false,
            }
        }
        if self
            .secrets
            .iter()
            .flatten()
            .any(|private| contains(output, private))
        {
            return Err(FAILURE.into());
        }
        Ok(())
    }
}

#[cfg(feature = "desktop")]
pub(super) fn query(
    backend: &Backend,
    profile: Profile,
    tool: &str,
    args: &Value,
    current: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    let guard = || {
        current()?;
        if settings::netdisk_profile(&backend.engine.app_data)? != profile {
            return Err("网盘连接或账号设置已变化，请重新读取".into());
        }
        Ok(())
    };
    let query = Query::parse(tool, args)?;
    let token = profile.token()?;
    let mut session = wire::Session::connect(token, &guard)?;
    let result = query_with(&query, |method, params| session.rpc(method, params, &guard))?;
    profile.hide_private(&result)?;
    guard()?;
    Ok(result)
}

#[cfg(feature = "desktop")]
fn query_with(
    query: &Query,
    mut rpc: impl FnMut(&str, Value) -> Result<Value, String>,
) -> Result<Value, String> {
    initialize(&mut rpc)?;
    let tool = query.tool();
    let (account_schema, requested_schema) = schemas(&mut rpc, tool)?;
    let (account, display_name) = current_account(&mut rpc, &account_schema)?;
    query.verify_account(&account)?;
    if tool == ACCOUNT {
        return Ok(json!({"errno":0,"data":{"uk":account,"netdisk_name":display_name}}));
    }
    let params = query.arguments(&requested_schema.ok_or(FAILURE)?)?;
    let raw = payload(rpc("tools/call", json!({"name":tool,"arguments":params}))?)?;
    Ok(json!({"errno":0,"data":query.response(&raw,&account)?}))
}

fn initialize(rpc: &mut impl FnMut(&str, Value) -> Result<Value, String>) -> Result<(), String> {
    let start = rpc(
        "initialize",
        json!({"protocolVersion":"2024-11-05","capabilities":{},
        "clientInfo":{"name":"workbench-products","version":"1"}}),
    )?;
    if !start["protocolVersion"].is_string()
        || !start["capabilities"].is_object()
        || !start["serverInfo"].is_object()
    {
        return Err(FAILURE.into());
    }
    rpc("notifications/initialized", json!({}))?;
    Ok(())
}

fn current_account(
    rpc: &mut impl FnMut(&str, Value) -> Result<Value, String>,
    schema: &Value,
) -> Result<(String, Option<String>), String> {
    validate_arguments(schema, &json!({}), 0)?;
    let user = payload(rpc("tools/call", json!({"name":ACCOUNT,"arguments":{}}))?)?;
    account(&user)
}

#[cfg(feature = "desktop")]
pub(super) fn issue_share(
    backend: &Backend,
    profile: &Profile,
    expected_account: &str,
    args: &Value,
    scope: &impl Fn() -> Result<(), String>,
    mark: impl FnOnce() -> Result<(), String>,
) -> Result<Value, String> {
    let guard = || {
        scope()?;
        if &settings::netdisk_profile(&backend.engine.app_data)? != profile {
            return Err("原分享账号授权已变化".into());
        }
        Ok(())
    };
    let mut session = wire::Session::connect(profile.token()?, &guard)?;
    let mut rpc = |method: &str, params: Value| session.rpc(method, params, &guard);
    issue_share_with(&mut rpc, expected_account, args, mark).and_then(|result| {
        profile.hide_private(&result)?;
        guard()?;
        Ok(result)
    })
}

fn issue_share_with(
    rpc: &mut impl FnMut(&str, Value) -> Result<Value, String>,
    expected_account: &str,
    args: &Value,
    mark: impl FnOnce() -> Result<(), String>,
) -> Result<Value, String> {
    initialize(rpc)?;
    let (account_schema, sharing) = schemas(rpc, SHARE)?;
    let (account, _) = current_account(rpc, &account_schema)?;
    if account != expected_account {
        return Err("原分享账号已变化".into());
    }
    validate_arguments(&sharing.ok_or(FAILURE)?, args, 0)?;
    mark()?;
    payload(rpc("tools/call", json!({"name":SHARE,"arguments":args}))?)
}

fn schemas(
    rpc: &mut impl FnMut(&str, Value) -> Result<Value, String>,
    tool: &str,
) -> Result<(Value, Option<Value>), String> {
    let mut names = HashSet::new();
    let mut cursors = HashSet::new();
    let mut cursor = Value::Null;
    let mut user = None;
    let mut requested = None;
    for _ in 0..20 {
        let params = if cursor.is_null() {
            json!({})
        } else {
            json!({"cursor":cursor})
        };
        let page = rpc("tools/list", params)?;
        for row in page["tools"].as_array().ok_or(FAILURE)? {
            let name = row["name"]
                .as_str()
                .filter(|name| !name.is_empty() && name.len() <= 128)
                .ok_or(FAILURE)?;
            if !names.insert(name.to_owned()) {
                return Err(FAILURE.into());
            }
            if name == ACCOUNT {
                user = Some(row["inputSchema"].clone());
            } else if name == tool {
                requested = Some(row["inputSchema"].clone());
            }
        }
        match &page["nextCursor"] {
            Value::Null => {
                return Ok((
                    user.filter(Value::is_object)
                        .ok_or("网盘未提供账号查询能力")?,
                    if tool == ACCOUNT {
                        None
                    } else {
                        Some(
                            requested
                                .filter(Value::is_object)
                                .ok_or("网盘未提供所请求的读取能力")?,
                        )
                    },
                ))
            }
            Value::String(next)
                if !next.is_empty() && next.len() <= 4096 && cursors.insert(next.clone()) =>
            {
                cursor = next.clone().into()
            }
            _ => return Err(FAILURE.into()),
        }
    }
    Err(FAILURE.into())
}

fn validate_arguments(schema: &Value, value: &Value, depth: u8) -> Result<(), String> {
    const KEYS: &[&str] = &[
        "type",
        "properties",
        "required",
        "additionalProperties",
        "description",
        "title",
        "default",
        "enum",
        "const",
        "minLength",
        "maxLength",
        "items",
        "minItems",
        "maxItems",
        "minimum",
        "maximum",
        "anyOf",
        "oneOf",
    ];
    let fields = schema.as_object().ok_or(FAILURE)?;
    if depth > 12 || fields.keys().any(|key| !KEYS.contains(&key.as_str())) {
        return Err(FAILURE.into());
    }
    for kind in ["anyOf", "oneOf"] {
        if let Some(alternatives) = schema.get(kind) {
            let variants = alternatives
                .as_array()
                .filter(|rows| (1..=16).contains(&rows.len()))
                .ok_or(FAILURE)?;
            let successes = variants
                .iter()
                .filter(|child| validate_arguments(child, value, depth + 1).is_ok())
                .count();
            if successes == 0 || (kind == "oneOf" && successes != 1) {
                return Err(FAILURE.into());
            }
        }
    }
    if schema
        .get("const")
        .is_some_and(|expected| expected != value)
        || schema.get("enum").is_some_and(|expected| {
            expected
                .as_array()
                .is_none_or(|choices| !choices.contains(value))
        })
    {
        return Err(FAILURE.into());
    }
    match schema["type"].as_str() {
        Some("object") | None
            if schema.get("properties").is_some() || schema["type"] == "object" =>
        {
            let actual = value.as_object().ok_or(FAILURE)?;
            if let Some(required) = schema.get("required") {
                if required.as_array().is_none_or(|keys| {
                    keys.iter()
                        .any(|key| key.as_str().is_none_or(|name| !actual.contains_key(name)))
                }) {
                    return Err(FAILURE.into());
                }
            }
            for (key, item) in actual {
                let rule = schema["properties"].get(key).ok_or(FAILURE)?;
                validate_arguments(rule, item, depth + 1)?;
            }
        }
        Some("array") => {
            let items = value.as_array().ok_or(FAILURE)?;
            let len = items.len() as u64;
            if len > 1000
                || schema["minItems"].as_u64().is_some_and(|min| len < min)
                || schema["maxItems"].as_u64().is_some_and(|max| len > max)
            {
                return Err(FAILURE.into());
            }
            if let Some(rule) = schema.get("items") {
                for item in items {
                    validate_arguments(rule, item, depth + 1)?;
                }
            }
        }
        Some("string") => {
            let text = value.as_str().ok_or(FAILURE)?;
            let len = text.encode_utf16().count() as u64;
            if len > 8192
                || schema["minLength"].as_u64().is_some_and(|min| len < min)
                || schema["maxLength"].as_u64().is_some_and(|max| len > max)
            {
                return Err(FAILURE.into());
            }
        }
        Some("integer" | "number") => {
            let number = value.as_f64().ok_or(FAILURE)?;
            if (schema["type"] == "integer" && !value.is_i64() && !value.is_u64())
                || schema["minimum"].as_f64().is_some_and(|min| number < min)
                || schema["maximum"].as_f64().is_some_and(|max| number > max)
            {
                return Err(FAILURE.into());
            }
        }
        Some("null") if value.is_null() => (),
        Some("boolean") if value.is_boolean() => (),
        None if schema["type"].is_null() => (),
        _ => return Err(FAILURE.into()),
    }
    Ok(())
}

fn payload(result: Value) -> Result<Value, String> {
    if result["isError"] == true {
        return Err(FAILURE.into());
    }
    let data = if result["structuredContent"].is_object() {
        result["structuredContent"].clone()
    } else {
        let mut texts = result["content"]
            .as_array()
            .ok_or(FAILURE)?
            .iter()
            .filter(|part| part["type"] == "text")
            .filter_map(|part| part["text"].as_str());
        let raw = texts
            .next()
            .filter(|raw| raw.len() <= 1024 * 1024)
            .ok_or(FAILURE)?;
        if texts.next().is_some() {
            return Err(FAILURE.into());
        }
        serde_json::from_str(raw).map_err(|_| FAILURE)?
    };
    if !data.is_object()
        || data["success"] == false
        || ["errno", "error_code"]
            .iter()
            .any(|key| data.get(*key).is_some_and(|v| v != 0))
    {
        return Err(FAILURE.into());
    }
    if data["data"].is_object() {
        Ok(data["data"].clone())
    } else {
        Ok(data)
    }
}

fn account(data: &Value) -> Result<(String, Option<String>), String> {
    let uk = numeric_id(&data["uk"]).ok_or("百度网盘未返回可确认的账号编号")?;
    let name = ["netdisk_name", "baidu_name"]
        .iter()
        .find_map(|key| data[*key].as_str())
        .filter(|name| safe_label(name, 256))
        .map(str::to_owned);
    Ok((uk, name))
}

fn safe_label(content: &str, max: usize) -> bool {
    !content.is_empty() && content.len() <= max && !content.chars().any(char::is_control)
}

fn numeric_id(value: &Value) -> Option<String> {
    if let Some(positive) = value.as_u64().filter(|id| *id > 0) {
        return Some(positive.to_string());
    }
    value
        .as_str()
        .filter(|id| {
            (1..=25).contains(&id.len())
                && id.bytes().all(|n| n.is_ascii_digit())
                && id.bytes().any(|n| n != b'0')
        })
        .map(str::to_owned)
}

#[cfg(all(test, feature = "desktop"))]
#[test]
fn netdisk_directory_uses_discovered_tools_and_the_same_account() {
    assert!(Query::parse(FILES, &json!({"dir":"/原目录","page":2})).is_err());
    let id = "1234567890123456789";
    let mut seen = Vec::new();
    let page = |tools| json!({"tools":tools});
    let query = Query::parse(
        FILES,
        &json!({"dir":"%2F原目录","page":2,"expectedAccountId":id}),
    )
    .unwrap();
    let output=query_with(&query,
        |method,params|{
            seen.push(method.to_owned());
            Ok(match method {
                "initialize"=>json!({"protocolVersion":"2024-11-05","capabilities":{},"serverInfo":{}}),
                "notifications/initialized"=>json!({}),
                "tools/list"=>page(json!([
                    {"name":ACCOUNT,"inputSchema":{"type":"object","properties":{}}},
                    {"name":FILES,"inputSchema":{"type":"object","required":["dir","page"],"properties":{"dir":{"type":"string"},"page":{"type":"integer","minimum":1}}}}
                ])),
                "tools/call" if params["name"]==ACCOUNT=>json!({"structuredContent":{"errno":0,"data":{"uk":id,"netdisk_name":"示例账号"}}}),
                "tools/call"=>{
                    assert_eq!(params["arguments"]["page"],2);
                    assert!(params["arguments"]["dir"].as_str().unwrap().starts_with("%2F"));
                    json!({"structuredContent":{"list":[{"fs_id":3,"path":"/原目录/课件","size":25,"category":6}],"has_more":1}})
                }
                _=>unreachable!()
            })
        }).unwrap();
    assert_eq!(
        seen,
        [
            "initialize",
            "notifications/initialized",
            "tools/list",
            "tools/call",
            "tools/call"
        ]
    );
    assert_eq!(output["data"]["accountId"], id);
    assert_eq!(output["data"]["list"][0]["isdir"], Value::Null);
    assert_eq!(output["data"]["hasMore"], true);
    assert!(query
        .response(&json!({"list":[{"fsid":1,"path":"/其他/文件"}]}), id)
        .is_err());
}

#[cfg(test)]
#[test]
fn product_share_marks_before_the_only_provider_write() {
    use std::cell::Cell;
    let marked = Cell::new(false);
    let writes = Cell::new(0);
    let args = json!({"fsid_list":"[\"5\"]","period":0,"pwd":"6666"});
    let mut rpc = |method: &str, params: Value| {
        Ok(match method {
            "initialize" => {
                json!({"protocolVersion":"2024-11-05","capabilities":{},"serverInfo":{}})
            }
            "notifications/initialized" => json!({}),
            "tools/list" => json!({"tools":[
                {"name":ACCOUNT,"inputSchema":{"type":"object"}},
                {"name":SHARE,"inputSchema":{"type":"object","properties":{
                    "fsid_list":{"type":"string"},"period":{"type":"integer"},"pwd":{"type":"string"}
                }}}
            ]}),
            "tools/call" if params["name"] == ACCOUNT => json!({"structuredContent":{"uk":1234}}),
            "tools/call" => {
                assert_eq!(params["name"], SHARE);
                assert!(marked.get());
                writes.set(writes.get() + 1);
                json!({"structuredContent":{"link":"https://pan.baidu.com/s/fixture","pwd":"6666","period":0}})
            }
            _ => unreachable!(),
        })
    };
    assert!(issue_share_with(&mut rpc, "9876", &args, || {
        marked.set(true);
        Ok(())
    })
    .is_err());
    assert!(!marked.get());
    assert!(issue_share_with(&mut rpc, "1234", &args, || Err("不可保存回执".into())).is_err());
    assert_eq!(writes.get(), 0);
    let result = issue_share_with(&mut rpc, "1234", &args, || {
        marked.set(true);
        Ok(())
    })
    .unwrap();
    assert_eq!(result["link"], "https://pan.baidu.com/s/fixture");
    assert_eq!(writes.get(), 1);
}
