use crate::transcript::escape;
use serde_json::{json, Map, Value};
use std::{collections::HashSet, fmt::Write};

pub const QUESTION: &str = "item/tool/requestUserInput";
pub const MCP: &str = "mcpServer/elicitation/request";

pub fn fields(method: &str, params: &Value) -> Option<String> {
    let mut out = String::new();
    if method == QUESTION {
        for (i, q) in questions(params)?.iter().enumerate() {
            let prompt = q["question"].as_str()?;
            let heading = q["header"]
                .as_str()
                .filter(|value| !value.is_empty())
                .unwrap_or(prompt);
            write!(out, "<fieldset><legend>{}</legend>", escape(heading)).unwrap();
            if heading != prompt {
                if q["id"]
                    .as_str()
                    .is_some_and(|id| id.starts_with("echo_write_"))
                {
                    write!(out, "<pre class=\"write-preview\">{}</pre>", escape(prompt)).unwrap();
                } else {
                    write!(out, "<p>{}</p>", escape(prompt)).unwrap();
                }
            }
            let options = question_options(q);
            if !options.is_empty() {
                write!(out, "<label>选择答案<select name=\"choice{i}\" required><option value=\"\">请选择</option>").unwrap();
                for (index, option) in options.iter().enumerate() {
                    let label = option["label"].as_str()?;
                    let description = option["description"]
                        .as_str()
                        .filter(|value| !value.is_empty());
                    let display = description
                        .map_or_else(|| label.to_owned(), |text| format!("{label} · {text}"));
                    write!(
                        out,
                        "<option value=\"{index}\">{}</option>",
                        escape(&display)
                    )
                    .unwrap();
                }
                if q["isOther"] == true {
                    out.push_str("<option value=\"other\">其他</option>");
                }
                out.push_str("</select></label>");
            }
            if options.is_empty() || q["isOther"] == true {
                let kind = if q["isSecret"] == true {
                    "password"
                } else {
                    "text"
                };
                let label = if options.is_empty() {
                    "回答"
                } else {
                    "选择其他时填写"
                };
                write!(out, "<label>{label}<input name=\"answer{i}\" maxlength=\"10000\" type=\"{kind}\" autocomplete=\"off\"></label>").unwrap();
            }
            out.push_str("</fieldset>");
        }
    } else {
        for (i, (name, field)) in properties(params)?.iter().enumerate() {
            let label = escape(field["title"].as_str().unwrap_or(name));
            let required = params["requestedSchema"]["required"]
                .as_array()
                .is_some_and(|required| required.iter().any(|key| key == name));
            let required = if required { " required" } else { "" };
            write!(out, "<label>{label}").unwrap();
            if let Some(description) = field["description"].as_str() {
                write!(out, "<small>{}</small>", escape(description)).unwrap();
            }
            let kind = field["type"].as_str()?;
            if let Some(options) = mcp_options(field) {
                write!(
                    out,
                    "<select name=\"field{i}\"{required}><option value=\"\">请选择</option>"
                )
                .unwrap();
                for (index, (_, title)) in options.iter().enumerate() {
                    write!(out, "<option value=\"{index}\">{}</option>", escape(title)).unwrap();
                }
                out.push_str("</select>");
            } else if kind == "boolean" {
                write!(out, "<select name=\"field{i}\"{required}><option value=\"\">请选择</option><option value=\"true\">是</option><option value=\"false\">否</option></select>").unwrap();
            } else {
                let (kind, step) = match kind {
                    "integer" => ("number", " step=\"1\""),
                    "number" => ("number", " step=\"any\""),
                    _ => ("text", " maxlength=\"10000\""),
                };
                write!(
                    out,
                    "<input type=\"{kind}\" name=\"field{i}\"{step}{required}>"
                )
                .unwrap();
            }
            out.push_str("</label>");
        }
    }
    Some(out)
}

pub fn answer(method: &str, params: &Value, fields: &Value) -> Option<Value> {
    if method == QUESTION {
        let mut answers = Map::new();
        for (i, question) in questions(params)?.iter().enumerate() {
            let options = question_options(question);
            let choice = fields[format!("choice{i}")].as_str().unwrap_or_default();
            let answer = if options.is_empty() || (choice == "other" && question["isOther"] == true)
            {
                fields[format!("answer{i}")].as_str()?.trim()
            } else {
                options.get(choice.parse::<usize>().ok()?)?["label"].as_str()?
            };
            if answer.is_empty() {
                return None;
            }
            answers.insert(
                question["id"].as_str()?.to_owned(),
                json!({"answers":[answer]}),
            );
        }
        Some(json!({"answers":answers}))
    } else {
        let mut content = Map::new();
        for (i, (name, field)) in properties(params)?.iter().enumerate() {
            let Some(raw) = fields[format!("field{i}")]
                .as_str()
                .filter(|value| !value.is_empty())
            else {
                continue;
            };
            let value = if let Some(options) = mcp_options(field) {
                options.get(raw.parse::<usize>().ok()?)?.0.into()
            } else {
                match field["type"].as_str()? {
                    "boolean" => raw.parse::<bool>().ok()?.into(),
                    "number" | "integer" => {
                        Value::Number(serde_json::Number::from_f64(raw.parse().ok()?)?)
                    }
                    _ => raw.into(),
                }
            };
            content.insert(name.to_string(), value);
        }
        Some(json!({"action":"accept","content":content}))
    }
}

fn questions(params: &Value) -> Option<&[Value]> {
    let questions = params["questions"].as_array()?;
    let mut ids = HashSet::new();
    if questions.is_empty()
        || !questions.iter().all(|question| {
            question["id"]
                .as_str()
                .is_some_and(|id| !id.is_empty() && ids.insert(id))
                && question["question"]
                    .as_str()
                    .is_some_and(|text| !text.is_empty())
        })
    {
        return None;
    }
    Some(questions)
}

fn question_options(question: &Value) -> Vec<&Value> {
    question["options"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|option| {
            option["label"]
                .as_str()
                .is_some_and(|label| !label.trim().is_empty())
        })
        .collect()
}

fn properties(params: &Value) -> Option<&Map<String, Value>> {
    crate::approval_validation::validate_mcp_schema(params).ok()
}

fn mcp_options(field: &Value) -> Option<Vec<(&str, &str)>> {
    if let Some(choices) = field["enum"].as_array() {
        return choices
            .iter()
            .map(|choice| choice.as_str().map(|value| (value, value)))
            .collect();
    }
    field["oneOf"]
        .as_array()?
        .iter()
        .map(|choice| {
            let value = choice["const"].as_str()?;
            Some((value, choice["title"].as_str().unwrap_or(value)))
        })
        .collect()
}
