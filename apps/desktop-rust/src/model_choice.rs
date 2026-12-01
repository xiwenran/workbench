use serde_json::{json, Value};

pub const SOL: &str = "gpt-6.2-sol";

pub fn stored(controls: &Value) -> Value {
    if controls["model"].is_null() && controls["effort"].is_null() {
        Value::Null
    } else {
        json!({"model":controls["model"],"effort":controls["effort"]})
    }
}

pub fn pair(value: &Value) -> Option<Value> {
    if value.as_object()?.len() != 2 {
        return None;
    }
    let model = value["model"].as_str()?;
    let effort = value["effort"].as_str()?;
    if !identifying(model, 128) || !identifying(effort, 32) {
        return None;
    }
    Some(json!({"model":model,"effort":effort}))
}

fn identifying(value: &str, limit: usize) -> bool {
    !value.is_empty() && value.len() <= limit && !value.chars().any(char::is_control)
}

pub fn resolve(catalogue: &Value, model: &str, effort: Option<&str>) -> Option<Value> {
    let option = catalogue
        .as_array()?
        .iter()
        .find(|option| option["model"] == model || option["id"] == model)?;
    let canonical = option["model"].as_str()?;
    let choices = option["supportedReasoningEfforts"].as_array()?;
    let declared = option["defaultReasoningEffort"].as_str();
    let effort = effort.or_else(|| {
        if canonical == SOL && choices.iter().any(|effort| effort == "medium") {
            return Some("medium");
        }
        declared
            .filter(|effort| choices.is_empty() || choices.iter().any(|value| value == *effort))
            .or_else(|| choices.first().and_then(Value::as_str))
    })?;
    if choices.iter().any(|choice| choice == effort)
        || choices.is_empty() && declared == Some(effort)
    {
        Some(json!({"model":canonical,"effort":effort}))
    } else {
        None
    }
}

pub fn preferred(catalogue: &Value, preference: &Value) -> Option<Value> {
    preference["model"]
        .as_str()
        .and_then(|model| resolve(catalogue, model, preference["effort"].as_str()))
        .or_else(|| resolve(catalogue, SOL, Some("medium")))
        .or_else(|| {
            let options = catalogue.as_array()?;
            let default = options
                .iter()
                .find(|option| option["isDefault"] == true)
                .or_else(|| options.first())?;
            resolve(catalogue, default["model"].as_str()?, None)
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chooses_sol_medium_and_validates_explicit_choices_against_catalogue() {
        let catalogue = json!([
            {"id":"sol-alias","model":SOL,"defaultReasoningEffort":"high","supportedReasoningEfforts":["medium","high"]},
            {"id":"astra","model":"gpt-6.2-astra","isDefault":true,"defaultReasoningEffort":"high","supportedReasoningEfforts":["high"]},
            {"id":"terra","model":"gpt-6.1-terra","defaultReasoningEffort":"medium","supportedReasoningEfforts":["medium"]}
        ]);
        assert_eq!(
            preferred(&catalogue, &Value::Null),
            Some(json!({"model":SOL,"effort":"medium"}))
        );
        assert_eq!(
            resolve(&catalogue, "astra", Some("high")),
            Some(json!({"model":"gpt-6.2-astra","effort":"high"}))
        );
        assert!(resolve(&catalogue, "astra", Some("low")).is_none());
        assert_eq!(
            resolve(&catalogue, "terra", None),
            Some(json!({"model":"gpt-6.1-terra","effort":"medium"}))
        );
    }
}
