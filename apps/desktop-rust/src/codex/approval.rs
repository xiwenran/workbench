use serde_json::{Map, Value};

pub fn validate(method: &str, request: &Value, answer: &Value) -> Result<(), &'static str> {
    let result = answer.as_object().ok_or("审批回答格式无效")?;
    match method {
        "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
            only_fields(result, &["decision"])?;
            decision(result, &["accept", "acceptForSession", "decline", "cancel"])?;
            // Keep the existing refusal path when the engine only advertises cancel.
            if matches!(
                result["decision"].as_str(),
                Some("accept" | "acceptForSession")
            ) && request["availableDecisions"]
                .as_array()
                .is_some_and(|choices| {
                    !choices
                        .iter()
                        .any(|choice| Some(choice) == result.get("decision"))
                })
            {
                return Err("审批决定不在此请求允许的范围内");
            }
            Ok(())
        }
        "applyPatchApproval" | "execCommandApproval" => {
            only_fields(result, &["decision"])?;
            decision(result, &["approved", "approved_for_session", "abort"])
        }
        "item/permissions/requestApproval" => {
            only_fields(result, &["permissions", "scope"])?;
            if result.get("scope").and_then(Value::as_str) != Some("turn") {
                return Err("权限范围只允许当前回合");
            }
            let requested = request["permissions"]
                .as_object()
                .ok_or("原始权限范围不可用")?;
            let granted = result
                .get("permissions")
                .and_then(Value::as_object)
                .ok_or("权限审批格式无效")?;
            if granted.iter().all(|(key, value)| {
                requested
                    .get(key)
                    .is_some_and(|allowed| within(value, allowed))
            }) {
                Ok(())
            } else {
                Err("权限超出当前请求范围")
            }
        }
        "item/tool/requestUserInput" => validate_user_input(request, result),
        "mcpServer/elicitation/request" => validate_mcp(request, result),
        _ => Err("未知审批请求，已拒绝提交"),
    }
}

fn only_fields(object: &Map<String, Value>, allowed: &[&str]) -> Result<(), &'static str> {
    if object.keys().all(|key| allowed.contains(&key.as_str())) {
        Ok(())
    } else {
        Err("审批回答包含未知字段")
    }
}

fn decision(result: &Map<String, Value>, valid: &[&str]) -> Result<(), &'static str> {
    match result.get("decision").and_then(Value::as_str) {
        Some(value) if valid.contains(&value) => Ok(()),
        _ => Err("审批决定无效"),
    }
}

fn within(granted: &Value, requested: &Value) -> bool {
    if granted == requested {
        return true;
    }
    match (granted, requested) {
        (Value::Bool(false), Value::Bool(true)) => true,
        (Value::Array(added), Value::Array(allowed)) => {
            added.iter().all(|item| allowed.contains(item))
        }
        (Value::Object(added), Value::Object(allowed)) => added
            .iter()
            .all(|(key, value)| allowed.get(key).is_some_and(|bound| within(value, bound))),
        _ => false,
    }
}

fn validate_user_input(request: &Value, result: &Map<String, Value>) -> Result<(), &'static str> {
    only_fields(result, &["answers"])?;
    let questions = request["questions"].as_array().ok_or("原始问题不可用")?;
    let answers = result
        .get("answers")
        .and_then(Value::as_object)
        .ok_or("用户输入回答格式无效")?;
    for (id, answer) in answers {
        let question = questions
            .iter()
            .find(|q| q["id"].as_str() == Some(id))
            .ok_or("回答不属于当前请求")?;
        let answer = answer.as_object().ok_or("回答内容格式无效")?;
        only_fields(answer, &["answers"])?;
        let choices = answer
            .get("answers")
            .and_then(Value::as_array)
            .ok_or("回答内容格式无效")?;
        for value in choices {
            let choice = value
                .as_str()
                .filter(|choice| choice.encode_utf16().count() <= 10_000)
                .ok_or("回答内容格式无效")?;
            if let Some(options) = question["options"]
                .as_array()
                .filter(|options| !options.is_empty())
            {
                if question["isOther"].as_bool() != Some(true)
                    && !options
                        .iter()
                        .any(|option| option["label"].as_str() == Some(choice))
                {
                    return Err("回答不属于当前选项");
                }
            }
        }
    }
    Ok(())
}

fn validate_mcp(request: &Value, result: &Map<String, Value>) -> Result<(), &'static str> {
    only_fields(result, &["action", "content", "_meta"])?;
    match result.get("action").and_then(Value::as_str) {
        Some("decline" | "cancel") => return Ok(()),
        Some("accept") if request["mode"].as_str() == Some("form") => (),
        Some("accept") => return Err("此 MCP 请求类型暂不支持确认"),
        _ => return Err("MCP 确认决定无效"),
    }
    let fields = validate_mcp_schema(request)?;
    let content = result
        .get("content")
        .and_then(Value::as_object)
        .ok_or("MCP 回答格式无效")?;
    if let Some(required) = request["requestedSchema"]["required"].as_array() {
        if required.iter().any(|key| {
            !key.as_str()
                .is_some_and(|key| fields.contains_key(key) && content.contains_key(key))
        }) {
            return Err("MCP 回答字段与请求不符");
        }
    }
    for (name, definition) in fields {
        validate_field(definition, content.get(name))?;
    }
    if content.keys().any(|name| !fields.contains_key(name)) {
        return Err("MCP 回答字段与请求不符");
    }
    Ok(())
}

pub fn validate_mcp_schema(request: &Value) -> Result<&Map<String, Value>, &'static str> {
    if request["mode"] != "form" {
        return Err("此 MCP 请求类型暂不支持确认");
    }
    let schema = request["requestedSchema"]
        .as_object()
        .ok_or("MCP 表单结构无效")?;
    only_fields(schema, &["type", "properties", "required", "$schema"])?;
    if schema.get("type").and_then(Value::as_str) != Some("object") {
        return Err("MCP 表单结构无效");
    }
    let fields = schema
        .get("properties")
        .and_then(Value::as_object)
        .ok_or("MCP 表单结构无效")?;
    if let Some(required) = schema.get("required") {
        if !required.as_array().is_some_and(|keys| {
            keys.iter()
                .all(|key| key.as_str().is_some_and(|key| fields.contains_key(key)))
        }) {
            return Err("MCP 表单结构无效");
        }
    }
    for field in fields.values() {
        validate_field(field, None)?;
    }
    Ok(fields)
}

fn validate_field(definition: &Value, answer: Option<&Value>) -> Result<(), &'static str> {
    let field = definition.as_object().ok_or("MCP 表单字段无效")?;
    only_fields(
        field,
        &[
            "type",
            "title",
            "description",
            "default",
            "enum",
            "oneOf",
            "minLength",
            "maxLength",
            "minimum",
            "maximum",
        ],
    )?;
    let kind = definition["type"]
        .as_str()
        .filter(|kind| ["string", "boolean", "number", "integer"].contains(kind))
        .ok_or("MCP 字段类型暂不支持")?;
    let has = |keys: &[&str]| keys.iter().any(|key| field.contains_key(*key));
    if kind != "string" && has(&["enum", "oneOf", "minLength", "maxLength"])
        || !matches!(kind, "number" | "integer") && has(&["minimum", "maximum"])
    {
        return Err("MCP 表单字段约束无效");
    }
    for key in ["minLength", "maxLength", "minimum", "maximum"] {
        if field.get(key).is_some_and(|value| !value.is_number()) {
            return Err("MCP 表单字段约束无效");
        }
    }
    let mut choices = None;
    if let Some(enumeration) = field.get("enum") {
        let enumeration = enumeration.as_array().ok_or("MCP 表单选项无效")?;
        choices = Some(
            enumeration
                .iter()
                .map(|item| item.as_str().ok_or("MCP 表单选项无效"))
                .collect::<Result<Vec<_>, _>>()?,
        );
    }
    if let Some(alternatives) = field.get("oneOf") {
        let alternatives = alternatives.as_array().ok_or("MCP 表单选项无效")?;
        let alternatives = alternatives
            .iter()
            .map(|choice| {
                only_fields(
                    choice.as_object().ok_or("MCP 表单选项无效")?,
                    &["const", "title"],
                )?;
                choice["const"].as_str().ok_or("MCP 表单选项无效")
            })
            .collect::<Result<Vec<_>, _>>()?;
        if choices.is_none() {
            choices = Some(alternatives);
        }
    }
    let Some(answer) = answer else { return Ok(()) };
    let number = answer.as_f64();
    let valid_type = match kind {
        "string" => answer.is_string(),
        "boolean" => answer.is_boolean(),
        "number" => number.is_some(),
        "integer" => number.is_some_and(|number| number.fract() == 0.0),
        _ => false,
    };
    if !valid_type {
        return Err("MCP 回答类型与请求不符");
    }
    if let Some(answer) = answer.as_str() {
        let len = answer.encode_utf16().count() as f64;
        if choices.is_some_and(|choices| !choices.contains(&answer)) {
            return Err("MCP 回答不属于请求选项");
        }
        if len > 10_000.0 || outside(len, definition, "minLength", "maxLength") {
            return Err("MCP 回答超出请求范围");
        }
    }
    if let Some(answer) = number {
        if outside(answer, definition, "minimum", "maximum") {
            return Err("MCP 回答超出请求范围");
        }
    }
    Ok(())
}

fn outside(value: f64, definition: &Value, min: &str, max: &str) -> bool {
    definition[min].as_f64().is_some_and(|min| value < min)
        || definition[max].as_f64().is_some_and(|max| value > max)
}

#[cfg(test)]
mod tests {
    use super::validate;
    use serde_json::json;

    #[test]
    fn permission_approval_is_a_subset_of_the_current_turn() {
        let method = "item/permissions/requestApproval";
        let request = json!({"permissions":{"fileSystem":{"read":["/project"],"write":["/project/output"]},"network":{"enabled":true}}});
        assert!(validate(
            method,
            &request,
            &json!({"scope":"turn","permissions":{"network":{"enabled":false}}})
        )
        .is_ok());
        assert!(validate(
            method,
            &request,
            &json!({"scope":"turn","permissions":{"fileSystem":{"write":["/"]}}})
        )
        .is_err());
        assert!(validate(
            method,
            &request,
            &json!({"scope":"session","permissions":{}})
        )
        .is_err());
    }

    #[test]
    fn mcp_accepts_supported_forms_and_rejects_hidden_fields_and_wrong_choices() {
        let request = json!({"mode":"form","requestedSchema":{"type":"object","properties":{"choice":{"type":"string","enum":["保留","拒绝"]}},"required":["choice"]}});
        let method = "mcpServer/elicitation/request";
        assert!(validate(
            method,
            &request,
            &json!({"action":"accept","content":{"choice":"保留"}})
        )
        .is_ok());
        assert!(validate(
            method,
            &request,
            &json!({"action":"accept","content":{"choice":"公开","private":true}})
        )
        .is_err());
        assert!(validate(
            method,
            &json!({"mode":"url"}),
            &json!({"action":"accept","content":{}})
        )
        .is_err());
    }
}
