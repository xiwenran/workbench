use super::{error, json_response, Backend, Body};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Method, Response, StatusCode};
use serde_json::{json, Value};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};

const PREFS_FILE: &str = "ai-provider-preferences.json";
const KEY_FILE: &str = "deepseek-api.key";
const MAX_BODY_BYTES: usize = 64 * 1024;

#[derive(Default)]
pub(crate) struct AiProviderState {
    inner: Mutex<InnerState>,
}

struct InnerState {
    loaded: bool,
    default_provider: String,
    model: String,
    effort: String,
    memory_key: Option<String>,
    remembered: bool,
    verified: bool,
    last_error: Option<String>,
}

impl Default for InnerState {
    fn default() -> Self {
        Self {
            loaded: false,
            default_provider: "openai".into(),
            model: "deepseek-flash".into(),
            effort: "high".into(),
            memory_key: None,
            remembered: false,
            verified: false,
            last_error: None,
        }
    }
}

pub(crate) fn deepseek_models() -> Value {
    json!([
        {
            "id": "deepseek-flash",
            "model": "deepseek-flash",
            "displayName": "DeepSeek-Flash",
            "isDefault": true,
            "defaultReasoningEffort": "high",
            "supportedReasoningEfforts": ["low", "high", "max"],
            "inputModalities": ["text", "image"]
        },
        {
            "id": "deepseek-reasoner",
            "model": "deepseek-reasoner",
            "displayName": "DeepSeek-Reasoner",
            "isDefault": false,
            "defaultReasoningEffort": "high",
            "supportedReasoningEfforts": ["low", "medium", "high"],
            "inputModalities": ["text"]
        },
        {
            "id": "deepseek-chat",
            "model": "deepseek-chat",
            "displayName": "DeepSeek-Chat",
            "isDefault": false,
            "defaultReasoningEffort": "low",
            "supportedReasoningEfforts": ["none", "low", "medium"],
            "inputModalities": ["text"]
        }
    ])
}

fn validate_deepseek_preference(model: &str, effort: &str) -> Result<(String, String), String> {
    let models = deepseek_models();
    let entry = models
        .as_array()
        .and_then(|list| list.iter().find(|item| item["model"].as_str() == Some(model)))
        .ok_or_else(|| "请选择 DeepSeek 支持的模型".to_string())?;
    let efforts = entry["supportedReasoningEfforts"]
        .as_array()
        .map(|arr| arr.iter().filter_map(Value::as_str).collect::<Vec<_>>())
        .unwrap_or_default();
    let chosen_effort = if efforts.contains(&effort) {
        effort.to_string()
    } else if effort.is_empty() {
        entry["defaultReasoningEffort"]
            .as_str()
            .unwrap_or("high")
            .to_string()
    } else {
        return Err("所选模型不支持该思考强度".into());
    };
    Ok((model.to_string(), chosen_effort))
}

fn key_file_path(app_data: &Path) -> PathBuf {
    app_data.join(KEY_FILE)
}

fn prefs_file_path(app_data: &Path) -> PathBuf {
    app_data.join(PREFS_FILE)
}

fn write_private_file(path: &Path, content: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建配置目录：{e}"))?;
    }
    let tmp = path.with_extension("tmp");
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts
        .open(&tmp)
        .map_err(|e| format!("无法写入配置文件：{e}"))?;
    file.write_all(content)
        .map_err(|e| format!("写入配置失败：{e}"))?;
    let _ = file.sync_all();
    drop(file);
    fs::rename(&tmp, path).map_err(|e| format!("保存配置文件失败：{e}"))?;
    Ok(())
}

impl AiProviderState {
    fn ensure_loaded(&self, app_data: &Path, inner: &mut InnerState) {
        if inner.loaded {
            return;
        }
        inner.loaded = true;
        if let Ok(bytes) = fs::read(prefs_file_path(app_data)) {
            if let Ok(value) = serde_json::from_slice::<Value>(&bytes) {
                if let Some(provider) = value["defaultProvider"].as_str() {
                    if provider == "openai" || provider == "deepseek" {
                        inner.default_provider = provider.into();
                    }
                }
                if let (Some(m), Some(e)) = (
                    value["preference"]["model"].as_str(),
                    value["preference"]["effort"].as_str(),
                ) {
                    if let Ok((vm, ve)) = validate_deepseek_preference(m, e) {
                        inner.model = vm;
                        inner.effort = ve;
                    }
                }
                if let Some(v) = value["verified"].as_bool() {
                    inner.verified = v;
                }
            }
        }
        if let Ok(raw) = fs::read_to_string(key_file_path(app_data)) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                inner.memory_key = Some(trimmed.into());
                inner.remembered = true;
            }
        }
    }

    fn persist_prefs(&self, app_data: &Path, inner: &InnerState) -> Result<(), String> {
        let payload = json!({
            "defaultProvider": inner.default_provider,
            "preference": {
                "model": inner.model,
                "effort": inner.effort,
            },
            "verified": inner.verified,
        });
        let bytes = serde_json::to_vec_pretty(&payload).map_err(|e| e.to_string())?;
        write_private_file(&prefs_file_path(app_data), &bytes)
    }

    pub(crate) fn snapshot(&self, app_data: &Path) -> Result<Value, String> {
        let mut inner = self.inner.lock().map_err(|_| "AI 服务状态暂不可用")?;
        self.ensure_loaded(app_data, &mut inner);
        let has_key = inner.memory_key.is_some();
        let state = if !has_key {
            "unconfigured"
        } else if inner.verified {
            "ready"
        } else {
            "configured"
        };
        Ok(json!({
            "defaultProvider": inner.default_provider,
            "providers": {
                "openai": {
                    "id": "openai",
                    "name": "OpenAI (ChatGPT / Codex)"
                },
                "deepseek": {
                    "id": "deepseek",
                    "name": "DeepSeek API",
                    "state": state,
                    "hasKey": has_key,
                    "remembered": inner.remembered,
                    "verified": inner.verified,
                    "error": inner.last_error,
                    "preference": {
                        "model": inner.model,
                        "effort": inner.effort,
                    },
                    "models": deepseek_models(),
                }
            }
        }))
    }

    pub(crate) fn set_default(&self, app_data: &Path, provider: &str) -> Result<Value, String> {
        if provider != "openai" && provider != "deepseek" {
            return Err("不支持的默认 AI 服务，仅支持 openai 或 deepseek".into());
        }
        {
            let mut inner = self.inner.lock().map_err(|_| "AI 服务状态暂不可用")?;
            self.ensure_loaded(app_data, &mut inner);
            inner.default_provider = provider.into();
            self.persist_prefs(app_data, &inner)?;
        }
        self.snapshot(app_data)
    }

    pub(crate) fn save_deepseek_key(
        &self,
        app_data: &Path,
        api_key: &str,
        remember: bool,
    ) -> Result<Value, String> {
        let key = api_key.trim();
        if key.is_empty() || key.len() > 8192 || key.chars().any(char::is_control) {
            return Err("DeepSeek API 密钥格式无效".into());
        }
        {
            let mut inner = self.inner.lock().map_err(|_| "AI 服务状态暂不可用")?;
            self.ensure_loaded(app_data, &mut inner);
            if remember {
                write_private_file(&key_file_path(app_data), key.as_bytes())?;
            } else {
                let _ = fs::remove_file(key_file_path(app_data));
            }
            inner.memory_key = Some(key.into());
            inner.remembered = remember;
            inner.verified = false;
            inner.last_error = None;
            self.persist_prefs(app_data, &inner)?;
        }
        self.snapshot(app_data)
    }

    pub(crate) fn disconnect_deepseek(&self, app_data: &Path) -> Result<Value, String> {
        {
            let mut inner = self.inner.lock().map_err(|_| "AI 服务状态暂不可用")?;
            self.ensure_loaded(app_data, &mut inner);
            let _ = fs::remove_file(key_file_path(app_data));
            inner.memory_key = None;
            inner.remembered = false;
            inner.verified = false;
            inner.last_error = None;
            if inner.default_provider == "deepseek" {
                inner.default_provider = "openai".into();
            }
            self.persist_prefs(app_data, &inner)?;
        }
        self.snapshot(app_data)
    }

    pub(crate) fn save_deepseek_preference(
        &self,
        app_data: &Path,
        model: &str,
        effort: &str,
    ) -> Result<Value, String> {
        let (valid_model, valid_effort) = validate_deepseek_preference(model, effort)?;
        {
            let mut inner = self.inner.lock().map_err(|_| "AI 服务状态暂不可用")?;
            self.ensure_loaded(app_data, &mut inner);
            inner.model = valid_model;
            inner.effort = valid_effort;
            self.persist_prefs(app_data, &inner)?;
        }
        self.snapshot(app_data)
    }

    pub(crate) fn test_deepseek(&self, app_data: &Path) -> Result<Value, String> {
        let key = {
            let mut inner = self.inner.lock().map_err(|_| "AI 服务状态暂不可用")?;
            self.ensure_loaded(app_data, &mut inner);
            inner
                .memory_key
                .clone()
                .ok_or_else(|| "请先保存 DeepSeek API 密钥".to_string())?
        };
        let curl_bin = if Path::new("/usr/bin/curl").is_file() {
            "/usr/bin/curl"
        } else {
            "curl"
        };
        let output = Command::new(curl_bin)
            .args([
                "-sS",
                "--max-time",
                "15",
                "-w",
                "\n%{http_code}",
                "-H",
                &format!("Authorization: Bearer {key}"),
                "https://api.deepseek.com/models",
            ])
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("无法发起 DeepSeek 连接测试：{e}"))?;
        let text = String::from_utf8_lossy(&output.stdout);
        let code = text
            .lines()
            .last()
            .and_then(|line| line.trim().parse::<u16>().ok())
            .unwrap_or(0);
        let ok = output.status.success() && (200..300).contains(&code);
        let err_msg = if ok {
            None
        } else if code == 401 || code == 403 {
            Some("DeepSeek API 密钥未通过鉴权，请检查密钥是否正确".to_string())
        } else if code > 0 {
            Some(format!("DeepSeek 接口返回状态码 {code}，请稍后重试"))
        } else {
            Some("无法连接 DeepSeek 接口，请检查网络或代理设置".to_string())
        };
        {
            let mut inner = self.inner.lock().map_err(|_| "AI 服务状态暂不可用")?;
            inner.verified = ok;
            inner.last_error = err_msg.clone();
            let _ = self.persist_prefs(app_data, &inner);
        }
        if let Some(msg) = err_msg {
            return Err(msg);
        }
        self.snapshot(app_data)
    }
}

pub(super) fn route(method: &Method, path: &str) -> bool {
    matches!(
        (method, path),
        (&Method::GET, "/api/ai/providers")
            | (&Method::PUT, "/api/ai/providers/default")
            | (&Method::PUT, "/api/ai/providers/deepseek/key")
            | (&Method::POST, "/api/ai/providers/deepseek/test")
            | (&Method::DELETE, "/api/ai/providers/deepseek")
            | (&Method::PUT, "/api/ai/providers/deepseek/preference")
    )
}

async fn read_json(body: Incoming) -> Result<Value, Response<Body>> {
    let bytes = Limited::new(body, MAX_BODY_BYTES)
        .collect()
        .await
        .map_err(|_| error(StatusCode::PAYLOAD_TOO_LARGE, "请求体过大"))?
        .to_bytes();
    serde_json::from_slice(&bytes).map_err(|_| error(StatusCode::BAD_REQUEST, "请求体必须是有效 JSON"))
}

pub(super) async fn handle(
    backend: Arc<Backend>,
    method: Method,
    path: String,
    body: Incoming,
) -> Response<Body> {
    let app_data = backend.engine.app_data.clone();
    match (method, path.as_str()) {
        (Method::GET, "/api/ai/providers") => {
            match tokio::task::spawn_blocking(move || backend.ai_providers.snapshot(&app_data)).await {
                Ok(Ok(data)) => json_response(StatusCode::OK, data),
                Ok(Err(msg)) => error(StatusCode::INTERNAL_SERVER_ERROR, &msg),
                Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "读取 AI 服务状态失败"),
            }
        }
        (Method::PUT, "/api/ai/providers/default") => {
            let input = match read_json(body).await {
                Ok(v) => v,
                Err(resp) => return resp,
            };
            let provider = input["provider"].as_str().unwrap_or("").to_string();
            match tokio::task::spawn_blocking(move || backend.ai_providers.set_default(&app_data, &provider)).await {
                Ok(Ok(data)) => json_response(StatusCode::OK, data),
                Ok(Err(msg)) => error(StatusCode::BAD_REQUEST, &msg),
                Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "保存默认服务失败"),
            }
        }
        (Method::PUT, "/api/ai/providers/deepseek/key") => {
            let input = match read_json(body).await {
                Ok(v) => v,
                Err(resp) => return resp,
            };
            let key = input["apiKey"].as_str().unwrap_or("").to_string();
            let remember = input["remember"].as_bool().unwrap_or(true);
            match tokio::task::spawn_blocking(move || {
                backend.ai_providers.save_deepseek_key(&app_data, &key, remember)
            })
            .await
            {
                Ok(Ok(data)) => json_response(StatusCode::OK, data),
                Ok(Err(msg)) => error(StatusCode::BAD_REQUEST, &msg),
                Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "保存密钥失败"),
            }
        }
        (Method::POST, "/api/ai/providers/deepseek/test") => {
            match tokio::task::spawn_blocking(move || backend.ai_providers.test_deepseek(&app_data)).await {
                Ok(Ok(data)) => json_response(StatusCode::OK, data),
                Ok(Err(msg)) => error(StatusCode::BAD_GATEWAY, &msg),
                Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "连接测试失败"),
            }
        }
        (Method::DELETE, "/api/ai/providers/deepseek") => {
            match tokio::task::spawn_blocking(move || backend.ai_providers.disconnect_deepseek(&app_data)).await {
                Ok(Ok(data)) => json_response(StatusCode::OK, data),
                Ok(Err(msg)) => error(StatusCode::INTERNAL_SERVER_ERROR, &msg),
                Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "断开 DeepSeek 失败"),
            }
        }
        (Method::PUT, "/api/ai/providers/deepseek/preference") => {
            let input = match read_json(body).await {
                Ok(v) => v,
                Err(resp) => return resp,
            };
            let model = input["model"].as_str().unwrap_or("").to_string();
            let effort = input["effort"].as_str().unwrap_or("").to_string();
            match tokio::task::spawn_blocking(move || {
                backend.ai_providers.save_deepseek_preference(&app_data, &model, &effort)
            })
            .await
            {
                Ok(Ok(data)) => json_response(StatusCode::OK, data),
                Ok(Err(msg)) => error(StatusCode::BAD_REQUEST, &msg),
                Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "保存 DeepSeek 模型偏好失败"),
            }
        }
        _ => error(StatusCode::NOT_FOUND, "未找到对应的 AI 服务接口"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deepseek_key_preferences_and_disconnect_lifecycle() {
        let dir = tempfile::tempdir().unwrap();
        let state = AiProviderState::default();
        let initial = state.snapshot(dir.path()).unwrap();
        assert_eq!(initial["defaultProvider"], "openai");
        assert_eq!(initial["providers"]["deepseek"]["hasKey"], false);

        let saved = state.save_deepseek_key(dir.path(), "test-key-1234", true).unwrap();
        assert_eq!(saved["providers"]["deepseek"]["hasKey"], true);
        assert_eq!(saved["providers"]["deepseek"]["remembered"], true);
        assert!(key_file_path(dir.path()).is_file());

        let switched = state.set_default(dir.path(), "deepseek").unwrap();
        assert_eq!(switched["defaultProvider"], "deepseek");

        let pref = state
            .save_deepseek_preference(dir.path(), "deepseek-reasoner", "medium")
            .unwrap();
        assert_eq!(pref["providers"]["deepseek"]["preference"]["model"], "deepseek-reasoner");
        assert_eq!(pref["providers"]["deepseek"]["preference"]["effort"], "medium");

        let reloaded = AiProviderState::default();
        let snap = reloaded.snapshot(dir.path()).unwrap();
        assert_eq!(snap["defaultProvider"], "deepseek");
        assert_eq!(snap["providers"]["deepseek"]["hasKey"], true);
        assert_eq!(snap["providers"]["deepseek"]["preference"]["model"], "deepseek-reasoner");

        let disconnected = reloaded.disconnect_deepseek(dir.path()).unwrap();
        assert_eq!(disconnected["defaultProvider"], "openai");
        assert_eq!(disconnected["providers"]["deepseek"]["hasKey"], false);
        assert!(!key_file_path(dir.path()).exists());
    }
}
