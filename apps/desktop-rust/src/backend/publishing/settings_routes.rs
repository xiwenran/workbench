use super::{feishu, yixiaoer::{self, music_library}, Backend};
use crate::backend::{error, json_response, Body};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Method, Request, Response, StatusCode};
use serde_json::{json, Value};
use std::sync::Arc;

#[derive(Clone, Copy)]
pub(in crate::backend) enum Action { TestConnection, Categories, Library, Validate }

pub(in crate::backend) fn route(method: &Method, path: &str) -> Option<Action> {
    Some(match (method, path) {
        (&Method::POST, "/api/zhifa/connection/test") => Action::TestConnection,
        (&Method::GET, "/api/zhifa/music/categories") => Action::Categories,
        (&Method::POST, "/api/zhifa/music/library") => Action::Library,
        (&Method::POST, "/api/zhifa/music/validate") => Action::Validate,
        _ => return None,
    })
}

pub(in crate::backend) async fn handle(backend: Arc<Backend>, action: Action, request: Request<Incoming>) -> Response<Body> {
    let data = if matches!(action, Action::Categories) {
        let src = format!("http://localhost/?{}", request.uri().query().unwrap_or_default());
        let Ok(url) = tauri::Url::parse(&src) else {
            return error(StatusCode::BAD_REQUEST, "配乐查询参数无效");
        };
        let mut data = serde_json::Map::new();
        for (key, value) in url.query_pairs() {
            if !matches!(key.as_ref(), "projectId" | "accountId")
                || data.insert(key.into_owned(), Value::String(value.into_owned())).is_some()
            {
                return error(StatusCode::BAD_REQUEST, "配乐查询参数无效");
            }
        }
        Value::Object(data)
    } else {
        let Ok(body) = Limited::new(request.into_body(), 16 * 1024).collect().await else {
            return error(StatusCode::BAD_REQUEST, "设置检查参数无效");
        };
        match serde_json::from_slice::<Value>(&body.to_bytes()) {
            Ok(data) if data.is_object() => data,
            _ => return error(StatusCode::BAD_REQUEST, "设置检查参数无效"),
        }
    };
    let Some(project) = data["projectId"].as_str().filter(|id| crate::conversations::is_thread_id(id)) else {
        return error(StatusCode::BAD_REQUEST, "发布工作区编号无效");
    };
    let project = project.to_owned();
    let value = tokio::task::spawn_blocking(move || {
        let anchor = feishu::ProjectAnchor::open(&backend, &project)?;
        let result = if matches!(action, Action::TestConnection) {
            match data["target"].as_str() {
                Some("feishu") => feishu::verify_connection(&backend).map_err(|error| (StatusCode::BAD_GATEWAY, error))?,
                Some("yixiaoer") => { yixiaoer::accounts(&backend, &project)?; }
                _ => return Err((StatusCode::BAD_REQUEST, "连接类型无效".into())),
            }
            json!({"connected":true})
        } else {
            music_library::run(&backend, &project, action, &data).map_err(|message| (StatusCode::CONFLICT, message))?
        };
        if !anchor.current(&backend, &project) {
            return Err((StatusCode::CONFLICT, "发布工作区已变化，请刷新".into()));
        }
        Ok(result)
    }).await;
    match value {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err((status, message))) => error(status, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "设置检查未完成"),
    }
}
