use crate::backend::Engine;
use crate::{codex::AppServer, model_choice};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::Path;

mod login;
pub(crate) use login::{open_in_browser, LoginState};

pub fn rate_limits(engine: &Engine) -> Result<Value, String> {
    let result = engine.request("account/rateLimits/read", json!({}))?;
    let limits = if let Some(buckets) = result["rateLimitsByLimitId"].as_object() {
        buckets
            .iter()
            .map(|(id, value)| rate_limit_bucket(id, value))
            .collect::<Vec<_>>()
    } else if !result["rateLimits"].is_null() {
        vec![rate_limit_bucket("codex", &result["rateLimits"])]
    } else {
        Vec::new()
    };
    Ok(json!(limits))
}

fn rate_limit_bucket(id: &str, value: &Value) -> Value {
    let window = |value: &Value| {
        if !value.is_object() {
            return Value::Null;
        }
        let numeric = |field: &str| value[field].as_number();
        json!({"usedPercent":numeric("usedPercent"),"windowDurationMins":numeric("windowDurationMins"),"resetsAt":numeric("resetsAt")})
    };
    json!({"limitId":id,"limitName":value["limitName"].as_str(),"primary":window(&value["primary"]),"secondary":window(&value["secondary"])})
}

pub fn validate_preference(engine: &Engine, preference: &Value) -> Result<(), String> {
    let account = engine.request("account/read", json!({"refreshToken":false}))?;
    if !matches!(
        account["account"]["type"].as_str(),
        Some("chatgpt" | "apiKey")
    ) {
        return Err("请先登录个人 Codex 账户".into());
    }
    let options = models(engine)?;
    let preference = model_choice::pair(preference).ok_or("模型与思考强度无效")?;
    model_choice::resolve(
        &options,
        preference["model"].as_str().unwrap_or_default(),
        preference["effort"].as_str(),
    ).map(|_| ()).ok_or_else(|| "当前账户不支持此模型或思考强度".into())
}

pub fn models(engine: &Engine) -> Result<Value, String> {
    list_models(|params| engine.request("model/list", params))
}

pub(crate) fn models_from_server(server: &AppServer) -> Result<Value, String> {
    list_models(|params| server.request("model/list", params))
}

pub(crate) fn turn_execution(
    server: &AppServer, app_data: &Path, requested: Option<&Value>,
) -> Result<Option<Value>, String> {
    let catalogue = models_from_server(server)?;
    if let Some(selection) = requested {
        let selection = model_choice::pair(selection).ok_or("模型与思考强度无效")?;
        return model_choice::resolve(
            &catalogue,
            selection["model"].as_str().unwrap_or_default(),
            selection["effort"].as_str(),
        ).map(Some).ok_or_else(|| "当前账户不支持此模型或思考强度".into());
    }
    let preference = crate::workspace::model_preference_at(app_data).map_err(|error| error.to_string())?;
    Ok(preference["model"].as_str()
        .and_then(|model| model_choice::resolve(&catalogue, model, preference["effort"].as_str()))
        .or_else(|| model_choice::resolve(&catalogue, model_choice::SOL, Some("medium"))))
}

fn list_models(mut request: impl FnMut(Value) -> Result<Value, String>) -> Result<Value, String> {
    let mut models = Vec::new();
    let mut cursor = None::<String>;
    let mut seen = HashSet::new();
    loop {
        let mut params = json!({"limit":20,"includeHidden":false});
        if let Some(cursor) = &cursor {
            params["cursor"] = cursor.as_str().into();
        }
        let page = request(params)?;
        let entries = page["data"].as_array().ok_or("原生模型列表格式无效")?;
        models.extend(entries.iter().filter_map(model_option));
        cursor = page["nextCursor"]
            .as_str()
            .filter(|cursor| !cursor.is_empty())
            .map(str::to_owned);
        match &cursor {
            None => return Ok(json!(models)),
            Some(cursor) if !seen.insert(cursor.clone()) => return Err("模型分页游标重复".into()),
            _ => (),
        }
    }
}

fn model_option(value: &Value) -> Option<Value> {
    let id = value["id"].as_str()?;
    let model = value["model"].as_str()?;
    let efforts: Vec<_> = value["supportedReasoningEfforts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|entry| entry["reasoningEffort"].as_str())
        .collect();
    let effort = if model == model_choice::SOL && efforts.contains(&"medium") {
        Some("medium")
    } else if efforts.contains(&"high") {
        Some("high")
    } else {
        value["defaultReasoningEffort"].as_str()
    };
    let modalities = value["inputModalities"]
        .as_array()
        .map(|items| items.iter().filter_map(Value::as_str).collect::<Vec<_>>())
        .unwrap_or_else(|| vec!["text", "image"]);
    let tiers: Vec<_> = value["serviceTiers"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|tier| {
            let mut selected = json!({"id":tier["id"].as_str()?,"name":tier["name"].as_str()?});
            if let Some(description) = tier["description"].as_str() {
                selected["description"] = description.into();
            }
            Some(selected)
        })
        .collect();
    Some(
        json!({"id":id,"model":model,"displayName":value["displayName"].as_str().unwrap_or(model),
        "isDefault":value["isDefault"]==true,"defaultReasoningEffort":effort,"supportedReasoningEfforts":efforts,
        "inputModalities":modalities,"serviceTiers":tiers,"defaultServiceTier":value["defaultServiceTier"].as_str()}),
    )
}
