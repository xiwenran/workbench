use super::{settings, Backend};
use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
use serde_json::{json, Value};
use std::collections::HashSet;

mod wire;

const ORIGIN: &str = "https://mcp-pan.baidu.com";
const FAILURE: &str = "百度网盘连接或响应未通过核验，请检查已保存的设置与授权";
const ACCOUNT: &str = "user_info";
const FILES: &str = "file_list";

#[derive(PartialEq, Eq)]
pub(super) struct Profile {
    pub(super) url: String,
    pub(super) secrets: [Option<String>; 3],
}

impl Profile {
    fn token(&self) -> Result<&str, String> {
        if self.url != format!("{ORIGIN}/sse") {
            return Err("请先保存百度网盘官方资料连接地址".into());
        }
        self.secrets[0]
            .as_deref()
            .filter(|value| {
                !value.is_empty() && value.len() <= 8192 && !value.chars().any(char::is_control)
            })
            .ok_or_else(|| "请先保存百度网盘资料连接凭据".into())
    }

    fn hide_private(&self, output: &Value) -> Result<(), String> {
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
    if tool == ACCOUNT {
        empty(args)?;
    } else if tool == FILES {
        directory_input(args)?;
    } else {
        return Err("此商品会话仅支持网盘账号和目录查询".into());
    }
    let token = profile.token()?;
    let mut session = wire::Session::connect(token, &guard)?;
    let result = query_with(tool, args, |method, params| {
        session.rpc(method, params, &guard)
    })?;
    profile.hide_private(&result)?;
    guard()?;
    Ok(result)
}

fn query_with(
    tool: &str,
    args: &Value,
    mut rpc: impl FnMut(&str, Value) -> Result<Value, String>,
) -> Result<Value, String> {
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
    let (account_schema, list_schema) = schemas(&mut rpc, tool == FILES)?;
    validate_arguments(&account_schema, &json!({}), 0)?;
    let user = payload(rpc("tools/call", json!({"name":ACCOUNT,"arguments":{}}))?)?;
    let (account, display_name) = account(&user)?;
    if tool == ACCOUNT {
        return Ok(json!({"errno":0,"data":{"uk":account,"netdisk_name":display_name}}));
    }
    let (path, page, expected) = directory_input(args)?;
    if expected.is_some_and(|previous| previous != account) {
        return Err("当前网盘账号与原目录查询不一致".into());
    }
    let params =
        json!({"dir":utf8_percent_encode(&path, NON_ALPHANUMERIC).to_string(),"page":page});
    validate_arguments(&list_schema.ok_or(FAILURE)?, &params, 0)?;
    let list = payload(rpc("tools/call", json!({"name":FILES,"arguments":params}))?)?;
    let list = directory_page(&list, &path, page, &account)?;
    Ok(json!({"errno":0,"data":list}))
}

fn schemas(
    rpc: &mut impl FnMut(&str, Value) -> Result<Value, String>,
    for_list: bool,
) -> Result<(Value, Option<Value>), String> {
    let mut names = HashSet::new();
    let mut cursors = HashSet::new();
    let mut cursor = Value::Null;
    let mut user = None;
    let mut list = None;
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
            match name {
                ACCOUNT => user = Some(row["inputSchema"].clone()),
                FILES => list = Some(row["inputSchema"].clone()),
                _ => (),
            }
        }
        match &page["nextCursor"] {
            Value::Null => {
                return Ok((
                    user.filter(Value::is_object)
                        .ok_or("网盘未提供账号查询能力")?,
                    if for_list {
                        Some(
                            list.filter(Value::is_object)
                                .ok_or("网盘未提供目录查询能力")?,
                        )
                    } else {
                        None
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

fn empty(args: &Value) -> Result<(), String> {
    if !args.as_object().is_some_and(serde_json::Map::is_empty) {
        return Err("网盘账号查询无需参数".into());
    }
    Ok(())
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

fn directory_input(args: &Value) -> Result<(String, u64, Option<&str>), String> {
    let fields = args.as_object().ok_or("网盘目录参数无效")?;
    if fields
        .keys()
        .any(|key| !matches!(key.as_str(), "dir" | "page" | "expectedAccountId"))
    {
        return Err("网盘目录查询仅接受目录、页码和原账号编号".into());
    }
    let raw = args["dir"]
        .as_str()
        .filter(|value| value.len() <= 8192)
        .ok_or("网盘目录无效")?;
    let path = if raw.starts_with('/') {
        raw.to_owned()
    } else {
        percent_decode_str(raw)
            .decode_utf8()
            .map_err(|_| "网盘目录编码无效")?
            .into_owned()
    };
    if !valid_path(&path) {
        return Err("网盘目录须为完整路径".into());
    }
    let page = match args.get("page") {
        None => 1,
        Some(page) => page
            .as_u64()
            .filter(|number| (1..=10000).contains(number))
            .ok_or("网盘目录页码无效")?,
    };
    let account = match args.get("expectedAccountId") {
        None if page == 1 => None,
        None => return Err("读取下一页须提供第一页返回的原网盘账号编号".into()),
        Some(id) if id.is_string() && numeric_id(id).is_some() => id.as_str(),
        _ => return Err("网盘原账号编号无效".into()),
    };
    Ok((path, page, account))
}

fn valid_path(path: &str) -> bool {
    path == "/"
        || (safe_label(path, 4096)
            && path.strip_prefix('/').is_some_and(|rest| {
                rest.split('/').all(|part| {
                    !part.is_empty() && part != "." && part != ".." && !part.contains('\\')
                })
            }))
}

fn directory_page(result: &Value, parent: &str, page: u64, account: &str) -> Result<Value, String> {
    let rows = result["list"]
        .as_array()
        .filter(|items| items.len() <= 1000)
        .ok_or("网盘目录列表无法核对")?;
    let mut ids = HashSet::new();
    let mut paths = HashSet::new();
    let mut list = Vec::with_capacity(rows.len());
    for row in rows {
        let id = numeric_id(&row["fs_id"])
            .or_else(|| numeric_id(&row["fsid"]))
            .ok_or("网盘对象编号无法核对")?;
        if ["fs_id", "fsid"].into_iter().any(|key| {
            row.get(key)
                .is_some_and(|value| numeric_id(value).as_deref() != Some(id.as_str()))
        }) {
            return Err("网盘对象编号不一致".into());
        }
        let path = row["path"].as_str().ok_or("网盘对象路径缺失")?;
        let path_in_scope = |candidate: &str| {
            valid_path(candidate)
                && candidate.rsplit_once('/').is_some_and(|(base, name)| {
                    !name.is_empty()
                        && if parent == "/" {
                            base.is_empty()
                        } else {
                            base == parent
                        }
                })
        };
        let path = if path_in_scope(path) {
            path.to_owned()
        } else {
            percent_decode_str(path)
                .decode_utf8()
                .ok()
                .filter(|path| path_in_scope(path))
                .ok_or("网盘返回了其他目录的对象")?
                .into_owned()
        };
        let label = path.rsplit('/').next().ok_or("网盘对象名称缺失")?;
        if !ids.insert(id.clone()) || !paths.insert(path.clone()) {
            return Err("网盘目录返回重复对象".into());
        }
        let isdir = row["isdir"].as_u64().filter(|flag| *flag <= 1);
        let size = row["size"].as_u64().or_else(|| {
            row["size"]
                .as_str()
                .and_then(|size| size.parse::<u64>().ok())
        });
        list.push(
            json!({"fs_id":id,"path":path,"server_filename":label,"size":size,"isdir":isdir}),
        );
    }
    let has_more = match result.get("has_more") {
        Some(value) => value.as_bool().or_else(|| {
            value
                .as_u64()
                .filter(|value| *value <= 1)
                .map(|value| value == 1)
        }),
        None => list.is_empty().then_some(false),
    };
    Ok(json!({"accountId":account,"dir":parent,"page":page,"list":list,"hasMore":has_more}))
}

#[cfg(test)]
#[test]
fn netdisk_directory_uses_discovered_tools_and_the_same_account() {
    assert!(directory_input(&json!({"dir":"/原目录","page":2})).is_err());
    let id = "1234567890123456789";
    let mut seen = Vec::new();
    let page = |tools| json!({"tools":tools});
    let output=query_with(FILES,&json!({"dir":"%2F原目录","page":2,"expectedAccountId":id}),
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
    assert!(directory_page(
        &json!({"list":[{"fsid":1,"path":"/其他/文件"}]}),
        "/原目录",
        1,
        id
    )
    .is_err());
}
