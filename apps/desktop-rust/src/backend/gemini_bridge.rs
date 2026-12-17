use super::{ai_providers, error, Backend, Body};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    body::{Bytes, Incoming},
    header, Method, Response, StatusCode,
};
use serde_json::{json, Map, Value};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Command, Stdio},
    sync::{Arc, OnceLock},
};
use subtle::ConstantTimeEq;

const MAX_REQUEST_BYTES: usize = 32 * 1024 * 1024;
const GEMINI_API_ORIGIN: &str = "https://generativelanguage.googleapis.com/v1beta";

static BRIDGE_INFO: OnceLock<(u16, String)> = OnceLock::new();

pub(crate) fn register_endpoint(port: u16) -> String {
    let (_, token) = BRIDGE_INFO.get_or_init(|| {
        let mut raw = [0u8; 24];
        let _ = getrandom::fill(&mut raw);
        let hex: String = raw.iter().map(|b| format!("{b:02x}")).collect();
        (port, hex)
    });
    token.clone()
}

pub(crate) fn endpoint_url() -> Option<String> {
    let (port, _) = BRIDGE_INFO.get()?;
    Some(format!("http://127.0.0.1:{port}/internal/gemini/v1"))
}

pub(crate) fn bridge_token() -> Option<String> {
    BRIDGE_INFO.get().map(|(_, token)| token.clone())
}

pub(super) fn route(method: &Method, path: &str) -> bool {
    method == Method::POST && path == "/internal/gemini/v1/responses"
}

fn verify_bearer(headers: &hyper::HeaderMap, expected: &str) -> bool {
    let Some(raw) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let Some(token) = raw.strip_prefix("Bearer ") else {
        return false;
    };
    if token.len() != expected.len() {
        return false;
    }
    token.as_bytes().ct_eq(expected.as_bytes()).into()
}

pub(super) async fn handle(
    backend: Arc<Backend>,
    headers: hyper::HeaderMap,
    body: Incoming,
) -> Response<Body> {
    let Some(expected) = bridge_token() else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "Gemini 本地桥接尚未初始化");
    };
    if !verify_bearer(&headers, &expected) {
        return error(StatusCode::UNAUTHORIZED, "Gemini 本地桥接未授权");
    }
    let bytes = match Limited::new(body, MAX_REQUEST_BYTES).collect().await {
        Ok(collected) => collected.to_bytes(),
        Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "Gemini 请求体过大"),
    };
    let req: Value = match serde_json::from_slice(&bytes) {
        Ok(v) => v,
        Err(_) => return error(StatusCode::BAD_REQUEST, "Gemini 请求体不是有效 JSON"),
    };
    let app_data = backend.engine.app_data.clone();
    match tokio::task::spawn_blocking(move || execute_responses_request(&app_data, &req)).await {
        Ok(Ok((status, content_type, payload))) => Response::builder()
            .status(status)
            .header(header::CONTENT_TYPE, content_type)
            .header(header::CACHE_CONTROL, "no-store")
            .body(Full::new(Bytes::from(payload)).boxed_unsync())
            .unwrap_or_else(|_| error(StatusCode::INTERNAL_SERVER_ERROR, "响应构造失败")),
        Ok(Err((status, msg))) => Response::builder()
            .status(status)
            .header(header::CONTENT_TYPE, "application/json")
            .body(
                Full::new(Bytes::from(
                    json!({"error": {"message": msg, "type": "gemini_bridge_error"}}).to_string(),
                ))
                .boxed_unsync(),
            )
            .unwrap_or_else(|_| error(StatusCode::INTERNAL_SERVER_ERROR, "错误响应构造失败")),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "Gemini 桥接执行异常"),
    }
}

fn sanitize_schema(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                if matches!(
                    k.as_str(),
                    "additionalProperties"
                        | "$schema"
                        | "strict"
                        | "$defs"
                        | "definitions"
                        | "default"
                        | "examples"
                        | "title"
                        | "exclusiveMinimum"
                        | "exclusiveMaximum"
                ) {
                    continue;
                }
                if k == "type" {
                    if let Some(arr) = v.as_array() {
                        let chosen = arr
                            .iter()
                            .filter_map(Value::as_str)
                            .find(|s| *s != "null")
                            .unwrap_or("string");
                        out.insert(k.clone(), json!(chosen));
                        continue;
                    }
                }
                out.insert(k.clone(), sanitize_schema(v));
            }
            if out.get("type").and_then(Value::as_str) == Some("object") && !out.contains_key("properties") {
                out.insert("properties".into(), json!({}));
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(sanitize_schema).collect()),
        other => other.clone(),
    }
}

fn parse_data_url_image(url: &str) -> Option<(String, String)> {
    let rest = url.strip_prefix("data:")?;
    let (meta, data) = rest.split_once(',')?;
    if !meta.ends_with(";base64") {
        return None;
    }
    let mime = meta.trim_end_matches(";base64");
    if mime.is_empty() || data.is_empty() {
        return None;
    }
    Some((mime.to_string(), data.to_string()))
}

fn extract_message_parts(content: &Value) -> Vec<Value> {
    let mut parts = Vec::new();
    match content {
        Value::String(s) if !s.is_empty() => parts.push(json!({"text": s})),
        Value::Array(arr) => {
            for item in arr {
                let kind = item["type"].as_str().unwrap_or("");
                match kind {
                    "input_text" | "output_text" | "text" => {
                        if let Some(text) = item["text"].as_str() {
                            if !text.is_empty() {
                                parts.push(json!({"text": text}));
                            }
                        }
                    }
                    "input_image" => {
                        let url = item["image_url"]
                            .as_str()
                            .or_else(|| item["image_url"]["url"].as_str())
                            .unwrap_or("");
                        if let Some((mime, data)) = parse_data_url_image(url) {
                            parts.push(json!({
                                "inlineData": {
                                    "mimeType": mime,
                                    "data": data
                                }
                            }));
                        }
                    }
                    _ => {
                        if let Some(text) = item["text"].as_str() {
                            if !text.is_empty() {
                                parts.push(json!({"text": text}));
                            }
                        }
                    }
                }
            }
        }
        _ => {}
    }
    parts
}

fn push_content_turn(contents: &mut Vec<Value>, role: &str, mut parts: Vec<Value>) {
    if parts.is_empty() {
        return;
    }
    if let Some(last) = contents.last_mut() {
        if last["role"].as_str() == Some(role) {
            if let Some(existing) = last["parts"].as_array_mut() {
                existing.append(&mut parts);
                return;
            }
        }
    }
    contents.push(json!({ "role": role, "parts": parts }));
}

pub(crate) fn translate_request(req: &Value) -> (String, Value, HashMap<String, bool>) {
    let model = req["model"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("gemini-4-neon")
        .to_string();

    let mut system_chunks: Vec<String> = Vec::new();
    if let Some(inst) = req["instructions"].as_str() {
        if !inst.trim().is_empty() {
            system_chunks.push(inst.to_string());
        }
    }

    let mut custom_tools: HashMap<String, bool> = HashMap::new();
    let mut function_declarations: Vec<Value> = Vec::new();
    if let Some(tools) = req["tools"].as_array() {
        for tool in tools {
            match tool["type"].as_str().unwrap_or("") {
                "function" => {
                    let Some(name) = tool["name"].as_str() else { continue };
                    let mut decl = json!({
                        "name": name,
                        "description": tool["description"].as_str().unwrap_or(""),
                    });
                    if let Some(params) = tool.get("parameters") {
                        decl["parameters"] = sanitize_schema(params);
                    }
                    function_declarations.push(decl);
                }
                "custom" => {
                    let Some(name) = tool["name"].as_str() else { continue };
                    custom_tools.insert(name.to_string(), true);
                    function_declarations.push(json!({
                        "name": name,
                        "description": tool["description"].as_str().unwrap_or(""),
                        "parameters": {
                            "type": "object",
                            "properties": {
                                "input": { "type": "string", "description": "Raw input string for this custom tool." }
                            },
                            "required": ["input"]
                        }
                    }));
                }
                _ => {}
            }
        }
    }

    let mut call_id_to_name: HashMap<String, String> = HashMap::new();
    let mut contents: Vec<Value> = Vec::new();

    match &req["input"] {
        Value::String(text) => {
            push_content_turn(&mut contents, "user", vec![json!({"text": text})]);
        }
        Value::Array(items) => {
            for item in items {
                let item_type = item["type"].as_str().unwrap_or("");
                let role = item["role"].as_str().unwrap_or("");
                match item_type {
                    "function_call" | "custom_tool_call" => {
                        let name = item["name"].as_str().unwrap_or("tool").to_string();
                        if let Some(cid) = item["call_id"].as_str() {
                            call_id_to_name.insert(cid.to_string(), name.clone());
                        }
                        let args = if item_type == "custom_tool_call" {
                            json!({ "input": item["input"].as_str().unwrap_or("") })
                        } else {
                            let raw_args = item["arguments"].as_str().unwrap_or("{}");
                            serde_json::from_str::<Value>(raw_args)
                                .ok()
                                .filter(Value::is_object)
                                .unwrap_or_else(|| json!({}))
                        };
                        push_content_turn(
                            &mut contents,
                            "model",
                            vec![json!({ "functionCall": { "name": name, "args": args } })],
                        );
                    }
                    "function_call_output" | "custom_tool_call_output" => {
                        let cid = item["call_id"].as_str().unwrap_or("");
                        let name = call_id_to_name
                            .get(cid)
                            .cloned()
                            .unwrap_or_else(|| "tool".to_string());
                        let out_text = match &item["output"] {
                            Value::String(s) => s.clone(),
                            other => other.to_string(),
                        };
                        push_content_turn(
                            &mut contents,
                            "user",
                            vec![json!({
                                "functionResponse": {
                                    "name": name,
                                    "response": { "output": out_text }
                                }
                            })],
                        );
                    }
                    "reasoning" => {}
                    _ => {
                        if matches!(role, "system" | "developer") {
                            for p in extract_message_parts(&item["content"]) {
                                if let Some(t) = p["text"].as_str() {
                                    system_chunks.push(t.to_string());
                                }
                            }
                        } else if role == "assistant" {
                            push_content_turn(&mut contents, "model", extract_message_parts(&item["content"]));
                        } else if role == "user" || item_type == "message" {
                            push_content_turn(&mut contents, "user", extract_message_parts(&item["content"]));
                        }
                    }
                }
            }
        }
        _ => {}
    }

    if contents.is_empty() {
        push_content_turn(&mut contents, "user", vec![json!({"text": "你好"})]);
    }

    let mut payload = json!({ "contents": contents });
    if !system_chunks.is_empty() {
        payload["systemInstruction"] = json!({
            "parts": [{ "text": system_chunks.join("\n\n") }]
        });
    }
    if !function_declarations.is_empty() {
        payload["tools"] = json!([{ "functionDeclarations": function_declarations }]);
    }

    let mut gen_cfg = Map::new();
    if let Some(max_tokens) = req["max_output_tokens"].as_u64() {
        gen_cfg.insert("maxOutputTokens".into(), json!(max_tokens));
    }
    if let Some(effort) = req["reasoning"]["effort"].as_str() {
        let is_gemini_4 = model.starts_with("gemini-4");
        match effort {
            "none" => {
                if !is_gemini_4 {
                    gen_cfg.insert("thinkingConfig".into(), json!({ "thinkingBudget": 0 }));
                }
            }
            "minimal" => {
                let level = if is_gemini_4 { "LOW" } else { "MINIMAL" };
                gen_cfg.insert(
                    "thinkingConfig".into(),
                    json!({ "thinkingLevel": level, "includeThoughts": true }),
                );
            }
            "low" => {
                gen_cfg.insert(
                    "thinkingConfig".into(),
                    json!({ "thinkingLevel": "LOW", "includeThoughts": true }),
                );
            }
            "medium" => {
                gen_cfg.insert(
                    "thinkingConfig".into(),
                    json!({ "thinkingLevel": "MEDIUM", "includeThoughts": true }),
                );
            }
            "high" => {
                gen_cfg.insert(
                    "thinkingConfig".into(),
                    json!({ "thinkingLevel": "HIGH", "includeThoughts": true }),
                );
            }
            "xhigh" | "max" => {
                let level = if is_gemini_4 { "XHIGH" } else { "HIGH" };
                gen_cfg.insert(
                    "thinkingConfig".into(),
                    json!({ "thinkingLevel": level, "includeThoughts": true }),
                );
            }
            _ => {}
        }
    }
    if !gen_cfg.is_empty() {
        payload["generationConfig"] = Value::Object(gen_cfg);
    }

    (model, payload, custom_tools)
}

fn sse_event(name: &str, payload: &Value) -> String {
    format!("event: {name}\ndata: {payload}\n\n")
}

pub(crate) fn translate_gemini_sse_lines<I>(
    model: &str,
    custom_tools: &HashMap<String, bool>,
    lines: I,
) -> Result<(String, Value), String>
where
    I: IntoIterator<Item = String>,
{
    let response_id = format!("resp_{}", uuid::Uuid::new_v4().simple());
    let mut sse_out = String::new();
    let created_resp = json!({
        "id": response_id,
        "object": "response",
        "status": "in_progress",
        "model": model,
        "output": []
    });
    sse_out.push_str(&sse_event(
        "response.created",
        &json!({ "type": "response.created", "response": created_resp }),
    ));
    sse_out.push_str(&sse_event(
        "response.in_progress",
        &json!({ "type": "response.in_progress", "response": created_resp }),
    ));

    let mut output_items: Vec<Value> = Vec::new();
    let mut msg_item_id: Option<String> = None;
    let mut msg_output_index: Option<usize> = None;
    let mut msg_text = String::new();
    let mut input_tokens: u64 = 0;
    let mut output_tokens: u64 = 0;
    let mut total_tokens: u64 = 0;
    let mut raw_non_sse = String::new();
    let mut saw_sse_data = false;

    for raw_line in lines {
        let line = raw_line.trim_end_matches(['\r', '\n']);
        if line.is_empty() || line.starts_with(':') {
            continue;
        }
        let Some(data_str) = line.strip_prefix("data:") else {
            raw_non_sse.push_str(line);
            continue;
        };
        let trimmed = data_str.trim();
        if trimmed.is_empty() || trimmed == "[DONE]" {
            continue;
        }
        saw_sse_data = true;
        let chunk: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(_) => continue,
        };
        if let Some(err_obj) = chunk.get("error") {
            let msg = err_obj["message"]
                .as_str()
                .unwrap_or("Google Gemini 接口返回错误");
            return Err(msg.to_string());
        }
        if let Some(usage) = chunk.get("usageMetadata") {
            input_tokens = usage["promptTokenCount"].as_u64().unwrap_or(input_tokens);
            output_tokens = usage["candidatesTokenCount"]
                .as_u64()
                .unwrap_or(output_tokens);
            total_tokens = usage["totalTokenCount"]
                .as_u64()
                .unwrap_or(input_tokens + output_tokens);
        }
        let Some(parts) = chunk.pointer("/candidates/0/content/parts").and_then(Value::as_array)
        else {
            continue;
        };
        for part in parts {
            if let Some(text) = part["text"].as_str() {
                if text.is_empty() {
                    continue;
                }
                if part["thought"].as_bool() == Some(true) {
                    sse_out.push_str(&sse_event(
                        "response.reasoning_summary_text.delta",
                        &json!({
                            "type": "response.reasoning_summary_text.delta",
                            "delta": text
                        }),
                    ));
                    continue;
                }
                if msg_item_id.is_none() {
                    let id = format!("msg_{}", uuid::Uuid::new_v4().simple());
                    let idx = output_items.len();
                    let added_item = json!({
                        "id": id,
                        "type": "message",
                        "status": "in_progress",
                        "role": "assistant",
                        "content": []
                    });
                    sse_out.push_str(&sse_event(
                        "response.output_item.added",
                        &json!({
                            "type": "response.output_item.added",
                            "output_index": idx,
                            "item": added_item
                        }),
                    ));
                    sse_out.push_str(&sse_event(
                        "response.content_part.added",
                        &json!({
                            "type": "response.content_part.added",
                            "item_id": id,
                            "output_index": idx,
                            "content_index": 0,
                            "part": { "type": "output_text", "text": "", "annotations": [] }
                        }),
                    ));
                    msg_item_id = Some(id);
                    msg_output_index = Some(idx);
                    output_items.push(added_item);
                }
                let id = msg_item_id.as_ref().unwrap();
                let idx = msg_output_index.unwrap();
                msg_text.push_str(text);
                sse_out.push_str(&sse_event(
                    "response.output_text.delta",
                    &json!({
                        "type": "response.output_text.delta",
                        "item_id": id,
                        "output_index": idx,
                        "content_index": 0,
                        "delta": text
                    }),
                ));
            } else if let Some(fc) = part.get("functionCall") {
                if let (Some(id), Some(idx)) = (msg_item_id.take(), msg_output_index.take()) {
                    close_message_item(&mut sse_out, &mut output_items, &id, idx, &msg_text);
                    msg_text.clear();
                }
                let name = fc["name"].as_str().unwrap_or("tool").to_string();
                let args = fc.get("args").cloned().unwrap_or_else(|| json!({}));
                let call_id = format!("call_{}", uuid::Uuid::new_v4().simple());
                let item_id = format!("fc_{}", uuid::Uuid::new_v4().simple());
                let idx = output_items.len();

                let is_custom = custom_tools.get(&name).copied().unwrap_or(false);
                if is_custom {
                    let raw_input = args["input"]
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| args.to_string());
                    let done_item = json!({
                        "id": item_id,
                        "type": "custom_tool_call",
                        "status": "completed",
                        "call_id": call_id,
                        "name": name,
                        "input": raw_input
                    });
                    sse_out.push_str(&sse_event(
                        "response.output_item.added",
                        &json!({
                            "type": "response.output_item.added",
                            "output_index": idx,
                            "item": {
                                "id": item_id,
                                "type": "custom_tool_call",
                                "status": "in_progress",
                                "call_id": call_id,
                                "name": name,
                                "input": ""
                            }
                        }),
                    ));
                    sse_out.push_str(&sse_event(
                        "response.output_item.done",
                        &json!({
                            "type": "response.output_item.done",
                            "output_index": idx,
                            "item": done_item
                        }),
                    ));
                    output_items.push(done_item);
                } else {
                    let args_str = serde_json::to_string(&args).unwrap_or_else(|_| "{}".into());
                    let done_item = json!({
                        "id": item_id,
                        "type": "function_call",
                        "status": "completed",
                        "call_id": call_id,
                        "name": name,
                        "arguments": args_str
                    });
                    sse_out.push_str(&sse_event(
                        "response.output_item.added",
                        &json!({
                            "type": "response.output_item.added",
                            "output_index": idx,
                            "item": {
                                "id": item_id,
                                "type": "function_call",
                                "status": "in_progress",
                                "call_id": call_id,
                                "name": name,
                                "arguments": ""
                            }
                        }),
                    ));
                    sse_out.push_str(&sse_event(
                        "response.function_call_arguments.delta",
                        &json!({
                            "type": "response.function_call_arguments.delta",
                            "item_id": item_id,
                            "output_index": idx,
                            "delta": args_str
                        }),
                    ));
                    sse_out.push_str(&sse_event(
                        "response.function_call_arguments.done",
                        &json!({
                            "type": "response.function_call_arguments.done",
                            "item_id": item_id,
                            "output_index": idx,
                            "arguments": args_str
                        }),
                    ));
                    sse_out.push_str(&sse_event(
                        "response.output_item.done",
                        &json!({
                            "type": "response.output_item.done",
                            "output_index": idx,
                            "item": done_item
                        }),
                    ));
                    output_items.push(done_item);
                }
            }
        }
    }

    if !saw_sse_data && !raw_non_sse.trim().is_empty() {
        if let Ok(err_json) = serde_json::from_str::<Value>(raw_non_sse.trim()) {
            let msg = err_json
                .pointer("/error/message")
                .and_then(Value::as_str)
                .or_else(|| err_json.pointer("/0/error/message").and_then(Value::as_str))
                .unwrap_or("Google Gemini 接口返回异常");
            return Err(msg.to_string());
        }
        return Err(format!("Google Gemini 返回无法解析的响应：{}", raw_non_sse.trim()));
    }

    if let (Some(id), Some(idx)) = (msg_item_id.take(), msg_output_index.take()) {
        close_message_item(&mut sse_out, &mut output_items, &id, idx, &msg_text);
    }

    let completed_resp = json!({
        "id": response_id,
        "object": "response",
        "status": "completed",
        "model": model,
        "output": output_items,
        "usage": {
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
            "total_tokens": total_tokens
        }
    });
    sse_out.push_str(&sse_event(
        "response.completed",
        &json!({
            "type": "response.completed",
            "response": completed_resp
        }),
    ));
    Ok((sse_out, completed_resp))
}

fn close_message_item(
    sse_out: &mut String,
    output_items: &mut [Value],
    id: &str,
    idx: usize,
    text: &str,
) {
    let part = json!({ "type": "output_text", "text": text, "annotations": [] });
    let done_item = json!({
        "id": id,
        "type": "message",
        "status": "completed",
        "role": "assistant",
        "content": [part]
    });
    sse_out.push_str(&sse_event(
        "response.output_text.done",
        &json!({
            "type": "response.output_text.done",
            "item_id": id,
            "output_index": idx,
            "content_index": 0,
            "text": text
        }),
    ));
    sse_out.push_str(&sse_event(
        "response.content_part.done",
        &json!({
            "type": "response.content_part.done",
            "item_id": id,
            "output_index": idx,
            "content_index": 0,
            "part": part
        }),
    ));
    sse_out.push_str(&sse_event(
        "response.output_item.done",
        &json!({
            "type": "response.output_item.done",
            "output_index": idx,
            "item": done_item
        }),
    ));
    if let Some(slot) = output_items.get_mut(idx) {
        *slot = done_item;
    }
}

fn execute_responses_request(
    app_data: &Path,
    req: &Value,
) -> Result<(StatusCode, &'static str, Vec<u8>), (StatusCode, String)> {
    let api_key = ai_providers::read_gemini_runtime_key(app_data).ok_or_else(|| {
        (
            StatusCode::UNAUTHORIZED,
            "请先在「设置 → 账号与额度 → Google Gemini」保存官方 API 密钥".to_string(),
        )
    })?;
    let (model, gemini_payload, custom_tools) = translate_request(req);
    let url = format!("{GEMINI_API_ORIGIN}/models/{model}:streamGenerateContent?alt=sse");
    let body_bytes = serde_json::to_vec(&gemini_payload)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("序列化请求失败：{e}")))?;

    let curl_bin = if Path::new("/usr/bin/curl").is_file() {
        "/usr/bin/curl"
    } else {
        "curl"
    };
    let mut cfg_file = tempfile::Builder::new()
        .prefix("gemini-curl-")
        .tempfile()
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("创建临时请求配置失败：{e}")))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(cfg_file.path(), std::fs::Permissions::from_mode(0o600));
    }
    let escaped_key = api_key.replace('\\', "\\\\").replace('"', "\\\"");
    writeln!(cfg_file, "header = \"x-goog-api-key: {escaped_key}\"")
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, format!("写入临时请求配置失败：{e}")))?;
    let _ = cfg_file.flush();
    let mut child = Command::new(curl_bin)
        .args([
            "-sS",
            "-N",
            "--max-time",
            "300",
            "-K",
            &cfg_file.path().display().to_string(),
            "-X",
            "POST",
            "-H",
            "Content-Type: application/json",
            "--data-binary",
            "@-",
            &url,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| (StatusCode::BAD_GATEWAY, format!("无法连接 Google Gemini：{e}")))?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(&body_bytes).map_err(|e| {
            (StatusCode::BAD_GATEWAY, format!("发送请求到 Google Gemini 失败：{e}"))
        })?;
    }

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| (StatusCode::BAD_GATEWAY, "无法读取 Google Gemini 响应流".to_string()))?;
    let lines: Vec<String> = BufReader::new(stdout).lines().map_while(Result::ok).collect();
    let output = child
        .wait_with_output()
        .map_err(|e| (StatusCode::BAD_GATEWAY, format!("等待 Google Gemini 响应失败：{e}")))?;

    if !output.status.success() && lines.is_empty() {
        let err_text = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err((
            StatusCode::BAD_GATEWAY,
            if err_text.is_empty() {
                "连接 Google Gemini 失败，请检查网络或代理设置".to_string()
            } else {
                format!("连接 Google Gemini 失败：{err_text}")
            },
        ));
    }

    let (sse_payload, completed_json) = translate_gemini_sse_lines(&model, &custom_tools, lines)
        .map_err(|msg| (StatusCode::BAD_GATEWAY, msg))?;

    let wants_stream = req["stream"].as_bool().unwrap_or(true);
    if wants_stream {
        Ok((StatusCode::OK, "text/event-stream; charset=utf-8", sse_payload.into_bytes()))
    } else {
        Ok((
            StatusCode::OK,
            "application/json",
            serde_json::to_vec(&completed_json).unwrap_or_default(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn translates_responses_request_with_tools_and_thinking() {
        let req = json!({
            "model": "gemini-4-neon",
            "instructions": "你是助手",
            "reasoning": { "effort": "high" },
            "tools": [
                {
                    "type": "function",
                    "name": "read_file",
                    "description": "读取文件",
                    "parameters": {
                        "type": "object",
                        "additionalProperties": false,
                        "properties": { "path": { "type": ["string", "null"] } },
                        "required": ["path"]
                    }
                }
            ],
            "input": [
                { "role": "user", "content": [{ "type": "input_text", "text": "看看 README" }] },
                { "type": "function_call", "call_id": "c1", "name": "read_file", "arguments": "{\"path\":\"README.md\"}" },
                { "type": "function_call_output", "call_id": "c1", "output": "hello" }
            ]
        });
        let (model, body, _) = translate_request(&req);
        assert_eq!(model, "gemini-4-neon");
        assert_eq!(body["systemInstruction"]["parts"][0]["text"], "你是助手");
        assert_eq!(body["generationConfig"]["thinkingConfig"]["thinkingLevel"], "HIGH");
        let params = &body["tools"][0]["functionDeclarations"][0]["parameters"];
        assert!(params.get("additionalProperties").is_none());
        assert_eq!(params["properties"]["path"]["type"], "string");
        assert_eq!(body["contents"][1]["parts"][0]["functionCall"]["name"], "read_file");
        assert_eq!(body["contents"][2]["parts"][0]["functionResponse"]["name"], "read_file");

        // Gemini 4 在 effort=xhigh 时透传官方 XHIGH，非 Gemini 4 兜底为 HIGH
        let g4_xhigh = json!({
            "model": "gemini-4-neon",
            "reasoning": { "effort": "xhigh" },
            "input": "你好"
        });
        let (_, g4_xhigh_body, _) = translate_request(&g4_xhigh);
        assert_eq!(g4_xhigh_body["generationConfig"]["thinkingConfig"]["thinkingLevel"], "XHIGH");

        let g3_xhigh = json!({
            "model": "gemini-3.8-flash",
            "reasoning": { "effort": "xhigh" },
            "input": "你好"
        });
        let (_, g3_xhigh_body, _) = translate_request(&g3_xhigh);
        assert_eq!(g3_xhigh_body["generationConfig"]["thinkingConfig"]["thinkingLevel"], "HIGH");

        // Gemini 4 在 effort=none 时不发送 thinkingBudget: 0，避免官方接口 400
        let g4_none = json!({
            "model": "gemini-4-hydrogen",
            "reasoning": { "effort": "none" },
            "input": "你好"
        });
        let (_, g4_body, _) = translate_request(&g4_none);
        assert!(g4_body.pointer("/generationConfig/thinkingConfig").is_none());
    }

    #[test]
    fn translates_gemini_sse_text_and_function_call() {
        let lines = vec![
            r#"data: {"candidates":[{"content":{"parts":[{"text":"先想一下","thought":true},{"text":"你好，"}]}}]}"#.to_string(),
            r#"data: {"candidates":[{"content":{"parts":[{"text":"世界"}]}}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":5,"totalTokenCount":15}}"#.to_string(),
            r#"data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"read_file","args":{"path":"a.txt"}}}]}}]}"#.to_string(),
        ];
        let (sse, completed) =
            translate_gemini_sse_lines("gemini-4-neon", &HashMap::new(), lines).unwrap();
        assert!(sse.contains("event: response.created"));
        assert!(sse.contains("event: response.reasoning_summary_text.delta"));
        assert!(sse.contains("event: response.output_text.delta"));
        assert!(sse.contains("event: response.function_call_arguments.done"));
        assert!(sse.contains("event: response.completed"));
        assert_eq!(completed["output"][0]["content"][0]["text"], "你好，世界");
        assert_eq!(completed["output"][1]["type"], "function_call");
        assert_eq!(completed["output"][1]["name"], "read_file");
        assert_eq!(completed["usage"]["total_tokens"], 15);
    }

    #[test]
    fn surfaces_google_api_error_cleanly() {
        let lines = vec![r#"{"error":{"code":400,"message":"API key not valid."}}"#.to_string()];
        let err = translate_gemini_sse_lines("gemini-4-neon", &HashMap::new(), lines).unwrap_err();
        assert!(err.contains("API key not valid"));
    }

    #[test]
    fn verifies_bridge_bearer_token_strictly() {
        let mut headers = hyper::HeaderMap::new();
        headers.insert(header::AUTHORIZATION, "Bearer secret123".parse().unwrap());
        assert!(verify_bearer(&headers, "secret123"));
        assert!(!verify_bearer(&headers, "secret124"));
        assert!(!verify_bearer(&hyper::HeaderMap::new(), "secret123"));
    }
}
