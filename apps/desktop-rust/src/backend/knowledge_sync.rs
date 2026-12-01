use super::{error, json_response, knowledge_save::current, Backend, Body};
use crate::{
    conversations::echo_hook_bundle,
    workspace::{
        knowledge::ingest::{digest, Edit, Library, Store, Target},
        Workspace,
    },
};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Method, Request, Response, StatusCode};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
};

mod preparation;
mod source;
pub(crate) use preparation::{instructions, prompt};
use source::{Route, Source};

const TTL_MS: i64 = 600_000;
const MAX_PAGE: usize = 1024 * 1024;
const VERSION: &str = "tuyan-single-page-v2";
static PREVIEWS: LazyLock<Mutex<HashMap<String, Preview>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

struct Preview {
    app: PathBuf,
    context: Context,
    project: String,
    draft: String,
    draft_stamp: Value,
    edit: Edit,
    value: Value,
}

struct Context {
    library: Library,
    route: Route,
    map_stamp: String,
    legacy_map_stamp: Option<String>,
    rule_stamp: String,
    rule_sha: String,
    rule_content: String,
    target: Target,
}

impl Context {
    fn host(&self) -> Result<Value, String> {
        Ok(
            json!({"routeId":self.route.route_id,"sourceFileSha256":self.rule_sha,
            "mapFingerprint":self.map_stamp,"targetZoneSha256":digest(self.target.zone(&self.route.zone)?)}),
        )
    }

    fn verify_sources(&self, app: &Path) -> Result<(), String> {
        self.library.check_active(app)?;
        let source = Source::load(app)?.ok_or("规则维护来源已断开")?;
        if source.map()?.fingerprint != self.map_stamp {
            return Err("固定同步映射或来源连接已变化".into());
        }
        if source.rule(&self.route)?.2 != self.rule_stamp {
            return Err("规则来源已变化".into());
        }
        self.library.check_active(app)
    }
}

struct Services<'a> {
    app: &'a Path,
    home: &'a Path,
    workspace: &'a Workspace,
    python: &'a Path,
}

pub(super) fn connect_source(app: &Path, root: PathBuf) -> Result<Value, String> {
    source::connect(app, root)
}

pub(super) async fn handle(backend: Arc<Backend>, request: Request<Incoming>) -> Response<Body> {
    let path = request.uri().path().to_owned();
    if request.uri().query().is_some() {
        return error(StatusCode::BAD_REQUEST, "固定同步请求不接受查询参数");
    }
    let input = match (request.method(), path.as_str()) {
        (&Method::GET, "/api/knowledge/sync/routes") => Value::Null,
        (
            &Method::POST,
            "/api/knowledge/sync/preview"
            | "/api/knowledge/sync/confirm"
            | "/api/knowledge/sync/start"
            | "/api/knowledge/sync/draft",
        ) => {
            let Ok(body) = Limited::new(request.into_body(), 16 * 1024).collect().await else {
                return error(StatusCode::PAYLOAD_TOO_LARGE, "固定同步请求过大");
            };
            let Ok(value) = serde_json::from_slice(&body.to_bytes()) else {
                return error(StatusCode::BAD_REQUEST, "固定同步请求必须为 JSON 对象");
            };
            value
        }
        _ => return error(StatusCode::NOT_FOUND, "固定同步入口不存在"),
    };
    let fields: &[&str] = match path.as_str() {
        "/api/knowledge/sync/preview" => &["projectId", "contentId", "routeId"],
        "/api/knowledge/sync/confirm" => &["previewId", "expectedPreviewHash", "confirmed"],
        "/api/knowledge/sync/start" => &["projectId", "routeId"],
        "/api/knowledge/sync/draft" => &[
            "projectId",
            "runId",
            "threadId",
            "turnId",
            "itemId",
            "expectedTextSha256",
            "confirmed",
        ],
        _ => &[],
    };
    if !fields.is_empty()
        && !input.as_object().is_some_and(|row| {
            row.len() == fields.len()
                && fields.iter().all(|key| {
                    if *key == "confirmed" {
                        row[*key] == true
                    } else {
                        string(&input, key).is_ok()
                    }
                })
        })
    {
        return error(
            StatusCode::BAD_REQUEST,
            "固定同步请求字段无效或尚未明确确认",
        );
    }
    match tokio::task::spawn_blocking(move || -> Result<Response<Body>, String> {
        let _guard = backend
            .native_mutation
            .lock()
            .map_err(|_| "固定同步暂不可用")?;
        let engine = &backend.engine;
        let app = &engine.app_data;
        if path.ends_with("/routes") && Source::load(app)?.is_none() {
            return Ok(json_response(
                StatusCode::OK,
                empty("请先在这里连接规则维护项目目录", 0, false),
            ));
        }
        let result = if path.ends_with("/confirm") {
            confirm(app, &backend.workspace, &input)
        } else {
            let (_, python) = echo_hook_bundle::bundled_python(engine)?;
            let services = Services {
                app,
                home: &engine.home,
                workspace: &backend.workspace,
                python: &python,
            };
            match path.as_str() {
                "/api/knowledge/sync/routes" => services.routes().map_err(Failure::from),
                "/api/knowledge/sync/preview" => services.preview(&input).map_err(Failure::from),
                "/api/knowledge/sync/start" => {
                    preparation::start(&services, engine, &input).map_err(Failure::from)
                }
                "/api/knowledge/sync/draft" => {
                    preparation::save(&services, engine, &input).map_err(Failure::from)
                }
                _ => unreachable!(),
            }
        };
        Ok(match result {
            Ok(value) => json_response(StatusCode::OK, value),
            Err(failure) => json_response(failure.status, failure.value),
        })
    })
    .await
    {
        Ok(Ok(response)) => response,
        Ok(Err(message)) => error(StatusCode::CONFLICT, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "固定同步暂不可用"),
    }
}

struct Failure {
    status: StatusCode,
    value: Value,
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        Self {
            status: StatusCode::CONFLICT,
            value: json!({"error":message,"code":"SYNC_REVIEW_REQUIRED"}),
        }
    }
}

fn string<'a>(input: &'a Value, key: &str) -> Result<&'a str, String> {
    input[key]
        .as_str()
        .filter(|text| !text.trim().is_empty() && text.chars().count() <= 500)
        .ok_or_else(|| format!("固定同步字段无效：{key}"))
}

fn empty(reason: &str, unauthorized: usize, source_configured: bool) -> Value {
    json!({"routes":[],"reason":reason,"unauthorized":unauthorized,"sourceConfigured":source_configured})
}

fn allowed(library: &Library, article: &str) -> bool {
    library.binding()["allowedDirectories"]
        .as_array()
        .is_some_and(|roots| {
            roots.iter().filter_map(Value::as_str).any(|dir| {
                dir == "."
                    || article
                        .strip_prefix(dir)
                        .is_some_and(|suffix| suffix.starts_with('/'))
            })
        })
}

impl Services<'_> {
    fn vault(&self) -> PathBuf {
        self.home.join("Obsidian/PersonalWiki")
    }

    fn routes(&self) -> Result<Value, String> {
        let Some(source) = Source::load(self.app)? else {
            return Ok(empty("请先在这里连接规则维护项目目录", 0, false));
        };
        let vault = self.vault();
        let map = source.map()?;
        let mut routes = source::parse(self.python, &map.content, &vault)?;
        let total = routes.len();
        let Ok(library) = Library::active(self.app) else {
            return Ok(empty("请先启用固定映射所使用的知识库", total, true));
        };
        if library.binding()["root"].as_str().map(Path::new) != Some(&vault) {
            return Ok(empty("当前知识库根目录与固定映射不一致", total, true));
        }
        routes.retain(|route| allowed(&library, &route.article));
        library.check_active(self.app)?;
        if Source::load(self.app)?
            .ok_or("规则维护来源已断开")?
            .map()?
            .fingerprint
            != map.fingerprint
        {
            return Err("固定同步映射读取期间变化，请刷新后继续".into());
        }
        let reason = if routes.is_empty() {
            "当前授权目录与固定映射没有交集"
        } else {
            "已列出当前授权范围内的固定同步关系"
        };
        Ok(
            json!({"reason":reason,"unauthorized":total-routes.len(),"routes":routes,"sourceConfigured":true}),
        )
    }

    fn context(&self, route_id: &str) -> Result<Context, String> {
        let source = Source::load(self.app)?.ok_or("请先连接规则维护项目目录")?;
        let library = Library::active(self.app)?;
        let vault = self.vault();
        if library.binding()["root"].as_str().map(Path::new) != Some(&vault) {
            return Err("当前知识库根目录与固定映射不一致".into());
        }
        let map = source.map()?;
        let route = source::parse(self.python, &map.content, &vault)?
            .into_iter()
            .find(|route| route.route_id == route_id && allowed(&library, &route.article))
            .ok_or("固定同步关系不存在或目标目录未授权")?;
        let (rule_content, rule_sha, rule_stamp) = source.rule(&route)?;
        let target = library.capture(&route.article, false)?;
        target.zone(&route.zone)?;
        let context = Context {
            library,
            route,
            map_stamp: map.fingerprint,
            legacy_map_stamp: map.legacy_fingerprint,
            rule_stamp,
            rule_sha,
            rule_content,
            target,
        };
        context.verify_sources(self.app)?;
        context.target.verify(&context.library)?;
        Ok(context)
    }

    fn preview(&self, input: &Value) -> Result<Value, String> {
        let project = string(input, "projectId")?;
        let draft = string(input, "contentId")?;
        let store = Store::open(self.workspace, project)?;
        let (item, text, draft_stamp) = read_draft(self.app, &store, draft)?;
        let context = self.context(string(input, "routeId")?)?;
        preparation::verify_draft_context(self.app, &store, &item, &draft_stamp, &context)?;
        let (content, diff) =
            current::compute_zone(self.python, &context.target, &text, &context.route.zone)?;
        if content.len() > MAX_PAGE {
            return Err("更新后的知识页超过 1 MiB".into());
        }
        let edit =
            context
                .library
                .edit_zone(self.app, &context.target, &content, &context.route.zone)?;
        context.verify_sources(self.app)?;
        context.target.verify(&context.library)?;
        let (fresh_item, _, fresh_stamp) = read_draft(self.app, &store, draft)?;
        if fresh_stamp != draft_stamp {
            return Err("预览期间源草稿已变化".into());
        }
        preparation::verify_draft_context(self.app, &store, &fresh_item, &fresh_stamp, &context)?;
        let preview_id = uuid::Uuid::new_v4().to_string();
        let now = now_ms();
        let mut value = json!({"previewId":preview_id,"expiresAt":now+TTL_MS,"operation":"replace_zone",
            "version":VERSION,"title":item["title"],"target":context.target.absolute,"targetPath":context.target.path,
            "route":context.route,"content":content,"originalContent":context.target.contents,"addedContent":text,
            "diff":diff,"bytes":content.len(),"sha256":digest(&content),"sourceSha256":draft_stamp["content"],
            "originalSha256":context.target.sha(),"sourceFileSha256":context.rule_sha,"sourceContent":context.rule_content,
            "draftContent":text,"draftProjectId":project,"draftContentId":draft,"draftSource":item["source"]});
        value["previewHash"] = json!(digest(
            json!([
                value,
                context.host()?,
                context.rule_stamp,
                context.library.binding(),
                context.target.stamp(),
                draft_stamp
            ])
            .to_string()
        ));
        let mut previews = PREVIEWS.lock().map_err(|_| "固定同步预览暂不可用")?;
        previews.retain(|_, preview| {
            preview.value["expiresAt"]
                .as_i64()
                .is_some_and(|expiry| expiry > now)
        });
        if previews.len() >= 32 {
            return Err("待确认的固定同步预览过多".into());
        }
        previews.insert(
            preview_id,
            Preview {
                app: self.app.into(),
                context,
                project: project.into(),
                draft: draft.into(),
                draft_stamp,
                edit,
                value: value.clone(),
            },
        );
        Ok(value)
    }
}

fn read_draft(app: &Path, store: &Store, id: &str) -> Result<(Value, String, Value), String> {
    let (item, text, stamp) = super::knowledge_save::read_draft(app, store, id, true)?;
    let tagged = item["kind"] == "text"
        && item["tool"] == "创作会话"
        && item["path"] == json!(store.path.join("content/items").join(format!("{id}.md")));
    let saved_reply = item["createdAt"].is_number()
        && matches!(item["status"].as_str(), Some("draft" | "confirmed"));
    if !tagged && !saved_reply {
        return Err("请选择当前项目内已保存的会话文字草稿".into());
    }
    preparation::verify_draft_record(app, store, &item, &stamp)?;
    Ok((item, text, stamp))
}

fn confirm(app: &Path, workspace: &Workspace, input: &Value) -> Result<Value, Failure> {
    if input["confirmed"] != true {
        return Err(Failure::from("请先明确确认来源和稿件的关系".to_owned()));
    }
    let preview = {
        let id = string(input, "previewId")?;
        let mut previews = PREVIEWS
            .lock()
            .map_err(|_| "固定同步预览暂不可用".to_owned())?;
        if !previews.get(id).is_some_and(|preview| preview.app == app) {
            return Err(Failure::from("固定同步预览已经消费或不存在".to_owned()));
        }
        previews.remove(id).expect("app-bound sync preview")
    };
    if preview.value["previewHash"] != input["expectedPreviewHash"]
        || preview.value["expiresAt"]
            .as_i64()
            .is_none_or(|expiry| expiry <= now_ms())
    {
        return Err(Failure::from("固定同步预览已过期或摘要不匹配".to_owned()));
    }
    let Preview {
        context,
        project,
        draft,
        draft_stamp,
        mut edit,
        value,
        ..
    } = preview;
    let guard = || {
        context.verify_sources(app)?;
        let store = Store::open(workspace, &project)?;
        let (item, _, stamp) = read_draft(app, &store, &draft)?;
        if stamp != draft_stamp {
            return Err("源草稿或项目目录已变化，请重新预览".into());
        }
        preparation::verify_draft_context(app, &store, &item, &stamp, &context)?;
        Ok(())
    };
    guard()?;
    context.target.verify(&context.library)?;
    let content = value["content"]
        .as_str()
        .ok_or_else(|| "同步预览缺少正文".to_owned())?;
    let after_swap = || {
        guard()?;
        let updated = context.library.capture(&context.target.path, false)?;
        if !context.target.same_location(&updated) || updated.contents != content {
            return Err("同步写入后正文或目录无法核对".into());
        }
        Ok(())
    };
    let recovery = edit.backup(app);
    let recovery_name = recovery
        .file_name()
        .and_then(|name| name.to_str())
        .and_then(|name| name.strip_suffix(".before.md"))
        .expect("fixed editor backup name");
    let receipt = recovery.with_file_name(format!("{recovery_name}.json"));
    let result = edit.confirm(app, &context.library, &context.target, &guard, &after_swap);
    let (checked, backup) = result.map_err(|message| {
        let unverified = context.target.verify(&context.library).is_err();
        Failure { status: if unverified { StatusCode::INTERNAL_SERVER_ERROR } else { StatusCode::CONFLICT },
            value: json!({"error":message,"code":"SYNC_UPDATE_FAILED","target":context.target.absolute,
                "stage":if unverified { "update_unverified" } else { "not_written" },"receiptPath":receipt}) }
    })?;
    let receipt_checked = (|| -> Result<(), String> {
        let parent = receipt.parent().ok_or("写入回执目录无法核对")?;
        let (directory, identity) = source::checked_dir(parent)?;
        let name = format!("{recovery_name}.json");
        let bytes = crate::workspace::read_scoped_bytes(&directory, &name, 16 * 1024)
            .map_err(|_| "写入回执不可读取")?
            .ok_or("写入回执缺失")?;
        let record: Value = serde_json::from_slice(&bytes).map_err(|_| "写入回执格式无效")?;
        if !crate::file_identity::matches_directory(parent, &identity)
            || record["id"] != recovery_name
            || record["path"] != checked.path
            || record["before"] != context.target.sha()
            || record["after"] != checked.sha()
            || record["status"] != "saved"
        {
            return Err("写入回执未核实".into());
        }
        Ok(())
    })();
    if let Err(message) = receipt_checked {
        return Err(Failure {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            value: json!({"error":message,"code":"SYNC_RECEIPT_UNVERIFIED","target":checked.absolute,
                "stage":"update_unverified","receiptPath":receipt,"backupPath":backup}),
        });
    }
    Ok(
        json!({"status":"saved","operation":"replace_zone","path":checked.path,"target":checked.absolute,
        "content":checked.contents,"bytes":content.len(),"sha256":checked.sha(),"route":context.route,
        "backupPath":backup,"receiptPath":receipt}),
    )
}

fn now_ms() -> i64 {
    (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

#[cfg(test)]
mod tests;
