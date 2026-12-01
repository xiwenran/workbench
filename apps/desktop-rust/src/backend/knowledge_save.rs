use super::{
    error, json_response,
    knowledge_ingest::markdown::{separator, wikilink, Visible},
    Backend, Body,
};
use crate::workspace::knowledge::ingest::{digest, Edit, Library, Store, Target};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Method, Request, Response, StatusCode};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io,
    path::Path,
    sync::{Arc, LazyLock, Mutex},
};

pub(super) mod current;

const TTL_MS: i64 = 600_000;
const MAX_PAGE: usize = 1024 * 1024;
const VERSION: &str = "tuyan-single-page-v2";
static PREVIEWS: LazyLock<Mutex<HashMap<String, Preview>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

enum Source {
    Draft {
        project: String,
        id: String,
        stamp: Value,
    },
    Page(Target),
}

struct Preview {
    library: Library,
    source: Source,
    target: Target,
    edit: Option<Edit>,
    value: Value,
}

pub(super) async fn handle(backend: Arc<Backend>, request: Request<Incoming>) -> Response<Body> {
    let path = request.uri().path().to_owned();
    let input = match (request.method(), path.as_str()) {
        (&Method::GET, "/api/knowledge/save/sections" | "/api/knowledge/pipeline/constraint") => {
            let query = request.uri().query().unwrap_or_default();
            if query.len() > 8 * 1024 {
                return error(StatusCode::BAD_REQUEST, "知识库保存查询过长");
            }
            let Ok(url) = tauri::Url::parse(&format!("http://localhost/?{query}")) else {
                return error(StatusCode::BAD_REQUEST, "知识库保存查询无效");
            };
            let mut values = serde_json::Map::new();
            for (key, value) in url.query_pairs() {
                if values
                    .insert(key.into_owned(), Value::String(value.into_owned()))
                    .is_some()
                {
                    return error(StatusCode::BAD_REQUEST, "知识库保存查询参数重复");
                }
            }
            Value::Object(values)
        }
        (
            &Method::POST,
            "/api/knowledge/save/preview"
            | "/api/knowledge/save/confirm"
            | "/api/knowledge/moc/preview"
            | "/api/knowledge/moc/confirm",
        ) => {
            if request.uri().query().is_some() {
                return error(StatusCode::BAD_REQUEST, "保存请求不接受额外查询参数");
            }
            let Ok(body) = Limited::new(request.into_body(), 16 * 1024).collect().await else {
                return error(StatusCode::PAYLOAD_TOO_LARGE, "知识库保存请求过大");
            };
            let Ok(input) = serde_json::from_slice(&body.to_bytes()) else {
                return error(StatusCode::BAD_REQUEST, "知识库保存请求必须是 JSON 对象");
            };
            input
        }
        _ => return error(StatusCode::NOT_FOUND, "知识库保存入口不存在"),
    };
    match tokio::task::spawn_blocking(move || {
        let _guard = backend
            .native_mutation
            .lock()
            .map_err(|_| "知识库保存暂不可用")?;
        dispatch(&backend, &path, &input)
    })
    .await
    {
        Ok(Ok(result)) => json_response(StatusCode::OK, result),
        Ok(Err(message)) => error(StatusCode::CONFLICT, &message),
        Err(_) => error(StatusCode::INTERNAL_SERVER_ERROR, "知识库保存暂不可用"),
    }
}

fn exact(value: &Value, fields: &[&str]) -> Result<(), String> {
    if value.as_object().is_some_and(|row| {
        row.len() == fields.len() && fields.iter().all(|key| row.contains_key(*key))
    }) {
        Ok(())
    } else {
        Err("知识库保存请求字段无效".into())
    }
}

fn string<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value[key]
        .as_str()
        .filter(|text| !text.trim().is_empty() && text.chars().count() <= 500)
        .ok_or_else(|| format!("知识库保存字段无效：{key}"))
}

fn dispatch(backend: &Backend, path: &str, input: &Value) -> Result<Value, String> {
    let app = &backend.engine.app_data;
    match path {
        "/api/knowledge/pipeline/constraint" => {
            exact(input, &["projectId", "contentId"])?;
            let store = Store::open(&backend.workspace, string(input, "projectId")?)?;
            read_draft(app, &store, string(input, "contentId")?, true)?;
            Ok(Value::Null)
        }
        "/api/knowledge/save/sections" => {
            exact(input, &["targetPath", "captureType"])?;
            let (path, capture_type) = section(input)?;
            let library = Library::active(app)?;
            let target = library.capture(path, false)?;
            library.check_active(app)?;
            Ok(json!({"targetPath":path,"captureType":capture_type,
                "anchors":current::anchors(&target.contents)}))
        }
        "/api/knowledge/save/preview" => draft_preview(backend, input),
        "/api/knowledge/moc/preview" => moc_preview(app, input),
        "/api/knowledge/save/confirm" => confirm(backend, input, false),
        "/api/knowledge/moc/confirm" => confirm(backend, input, true),
        _ => Err("知识库保存入口不存在".into()),
    }
}

pub(super) fn read_draft(
    app: &Path,
    store: &Store,
    id: &str,
    allow_sync: bool,
) -> Result<(Value, String, Value), String> {
    let (item, body, stamp) = store.draft_snapshot(id)?;
    if item["knowledgeIngest"].is_object() || item["knowledgeIntake"].is_object() {
        return Err("请选择项目内保存的会话文字草稿".into());
    }
    if !allow_sync && !item["source"]["hostSyncContext"].is_null() {
        return Err("此草稿绑定同步关系，请在原同步入口审阅".into());
    }
    // Pipeline drafts carry a host-only destination binding in a separate record.
    let pipeline = app.join("echo-pipeline-review");
    match pipeline.symlink_metadata() {
        Err(error) if error.kind() == io::ErrorKind::NotFound => (),
        Ok(metadata) if metadata.is_dir() && !metadata.is_symlink() => {
            if !pipeline
                .join(format!("{id}.json"))
                .symlink_metadata()
                .is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
            {
                return Err("此草稿绑定管线指定的知识页，请回原管线审阅".into());
            }
        }
        _ => return Err("项目草稿的管线归属无法验证".into()),
    }
    Ok((item, body, stamp))
}

fn section(input: &Value) -> Result<(&str, &str), String> {
    let path = string(input, "targetPath")?;
    let capture_type = string(input, "captureType")?;
    let parts: Vec<_> = path.split('/').collect();
    match capture_type {
        "pitfall" if matches!(parts.as_slice(), ["项目", _, "踩坑记录.md"]) => {
            Ok((path, capture_type))
        }
        "standard" if path == "规范/内容系统总规范.md" => Ok((path, capture_type)),
        _ => Err("此记录类型需要对应的固定知识页".into()),
    }
}

fn draft_preview(backend: &Backend, input: &Value) -> Result<Value, String> {
    let app = &backend.engine.app_data;
    let operation = string(input, "operation")?;
    let mut fields = vec!["projectId", "contentId", "targetPath", "operation"];
    if operation == "section_append" {
        fields.extend(["captureType", "anchor"]);
    }
    exact(input, &fields)?;
    let path = string(input, "targetPath")?;
    let project = string(input, "projectId")?;
    let id = string(input, "contentId")?;
    let store = Store::open(&backend.workspace, project)?;
    let (item, draft_text, stamp) = read_draft(app, &store, id, false)?;
    let library = Library::active(app)?;
    let target = library.capture(path, operation == "create_only")?;
    let added;
    let content;
    let diff;
    match operation {
        "create_only" | "append" => {
            added = format!("{}{}\n", separator(&target.contents), draft_text.trim());
            diff = appended_diff(&target, &added);
            content = format!("{}{added}", target.contents);
        }
        "replace_zone" | "section_append" => {
            let section = if operation == "section_append" {
                let (_, capture_type) = section(input)?;
                let anchor = string(input, "anchor")?;
                if !current::anchors(&target.contents).contains(&anchor) {
                    return Err("请选择真实且唯一的目标章节".into());
                }
                Some((capture_type, anchor))
            } else {
                None
            };
            (content, diff) = current::compute(&backend.engine, &target, &draft_text, section)?;
            added = draft_text;
        }
        _ => return Err("保存方式无效".into()),
    }
    let details = json!({"operation":operation,"title":item["title"],"content":content,
        "addedContent":added,"diff":diff,"sourceSha256":stamp["content"],
        "draftSource":item["source"],"captureType":input["captureType"],"anchor":input["anchor"]});
    let source = Source::Draft {
        project: project.into(),
        id: id.into(),
        stamp,
    };
    remember(app, library, source, target, details)
}

fn moc_preview(app: &Path, input: &Value) -> Result<Value, String> {
    exact(input, &["sourcePath", "expectedSourceSha", "mocPath"])?;
    let source_path = string(input, "sourcePath")?;
    let moc_path = string(input, "mocPath")?;
    if [source_path, moc_path].iter().any(|path| {
        path.chars()
            .any(|ch| ch.is_control() || "[]()#|`<>\\*{}_!".contains(ch))
    }) {
        return Err("路径包含不能安全写入链接的字符".into());
    }
    let parts: Vec<_> = moc_path.split('/').collect();
    let Some(folder) = moc_path.strip_suffix("MOC.md") else {
        return Err("请选择已存在的项目 MOC.md".into());
    };
    if !matches!(parts.as_slice(), ["项目", _, "MOC.md"])
        || !source_path.starts_with(folder)
        || source_path == moc_path
    {
        return Err("请选择同项目目录中的知识页和导航页".into());
    }
    let library = Library::active(app)?;
    let source = library.capture(source_path, false)?;
    if source.sha() != string(input, "expectedSourceSha")? {
        return Err("已保存知识页已变化，请重新核对来源".into());
    }
    let target = library.capture(moc_path, false)?;
    if source.same_file(&target) {
        return Err("源知识页与导航页不能是同一个文件".into());
    }
    let visible = Visible::parse(&target.contents)?;
    if visible.contains_link(source_path)? {
        return Ok(
            json!({"status":"already_linked","sourcePath":source_path,"targetPath":moc_path}),
        );
    }
    let added = format!(
        "{}{}- [[{}]]\n",
        separator(&target.contents),
        visible.moc_heading()?,
        wikilink(source_path)?
    );
    let details = json!({"status":"preview","sourcePath":source_path,"operation":"append",
        "title":"加入项目导航页","content":format!("{}{added}",target.contents),"addedContent":added,
        "diff":appended_diff(&target, &added),"sourceSha256":source.sha()});
    remember(app, library, Source::Page(source), target, details)
}

fn appended_diff(target: &Target, added: &str) -> String {
    let original = if target.contents.is_empty() {
        "/dev/null"
    } else {
        &target.path
    };
    let lines = added
        .lines()
        .map(|line| format!("+{line}\n"))
        .collect::<String>();
    format!("--- {original}\n+++ {}\n{lines}", target.path)
}

fn remember(
    app: &Path,
    library: Library,
    source: Source,
    target: Target,
    mut value: Value,
) -> Result<Value, String> {
    let content = value["content"]
        .as_str()
        .filter(|text| text.len() <= MAX_PAGE)
        .ok_or("保存后的知识页超过 1 MiB 上限")?;
    let bytes = content.len();
    let sha = digest(content);
    let edit = match value["operation"].as_str() {
        Some("create_only") => None,
        Some("replace_zone") => Some(library.edit_current(app, &target, content)?),
        _ => Some(library.edit(app, &target, content)?),
    };
    library.check_active(app)?;
    target.verify(&library)?;
    let id = uuid::Uuid::new_v4().to_string();
    let now = now_ms();
    value["previewId"] = json!(id);
    value["expiresAt"] = json!(now + TTL_MS);
    value["target"] = json!(target.absolute);
    value["targetPath"] = json!(target.path);
    value["originalContent"] = json!(target.contents);
    value["bytes"] = json!(bytes);
    value["sha256"] = json!(sha);
    value["version"] = json!(VERSION);
    if edit.is_some() {
        value["originalSha256"] = json!(target.sha());
    }
    let source_identity = match &source {
        Source::Draft { project, id, stamp } => json!({"project":project,"id":id,"stamp":stamp}),
        Source::Page(page) => page.stamp(),
    };
    value["previewHash"] = json!(digest(
        json!([value, library.binding(), target.stamp(), source_identity]).to_string()
    ));
    let mut previews = PREVIEWS.lock().map_err(|_| "知识库保存预览暂不可用")?;
    previews.retain(|_, preview| {
        preview.value["expiresAt"]
            .as_i64()
            .is_some_and(|end| end > now)
    });
    if previews.len() >= 32 {
        return Err("待确认预览过多，请稍后重试".into());
    }
    previews.insert(
        id,
        Preview {
            library,
            source,
            target,
            edit,
            value: value.clone(),
        },
    );
    Ok(value)
}

fn confirm(backend: &Backend, input: &Value, moc: bool) -> Result<Value, String> {
    exact(input, &["previewId", "expectedPreviewHash", "confirmed"])?;
    if input["confirmed"] != true {
        return Err("请先审阅并明确确认本次保存".into());
    }
    let id = string(input, "previewId")?;
    let mut previews = PREVIEWS.lock().map_err(|_| "知识库保存预览暂不可用")?;
    let matching = previews.get(id).is_some_and(|preview| {
        matches!(preview.source, Source::Page(_)) == moc
            && preview.value["previewHash"] == input["expectedPreviewHash"]
            && preview.value["expiresAt"]
                .as_i64()
                .is_some_and(|end| end > now_ms())
    });
    if !matching {
        return Err("保存预览过期或校验不匹配，请重新预览".into());
    }
    let mut preview = previews.remove(id).ok_or("保存预览已失效")?;
    drop(previews);
    let app = &backend.engine.app_data;
    let guard = || {
        preview.library.check_active(app)?;
        match &preview.source {
            Source::Draft { project, id, stamp } => {
                let store = Store::open(&backend.workspace, project)?;
                if read_draft(app, &store, id, false)?.2 != *stamp {
                    return Err("源草稿已变化，请重新预览".into());
                }
                Ok(())
            }
            Source::Page(source) => source.verify(&preview.library),
        }
    };
    guard()?;
    preview.target.verify(&preview.library)?;
    let content = string_page(&preview.value)?;
    let checked = if let Some(edit) = &mut preview.edit {
        let after_swap = || {
            guard()?;
            let updated = preview.library.capture(&preview.target.path, false)?;
            if !preview.target.same_location(&updated) || updated.contents != content {
                return Err("替换后的正文或目录归属无法核对".into());
            }
            Ok(())
        };
        edit.confirm(app, &preview.library, &preview.target, &guard, &after_swap)?
            .0
    } else {
        preview
            .library
            .create(app, &preview.target, content, &guard)?
    };
    if checked.contents != content {
        return Err("写入后正文核验失败，请先核对目标文件".into());
    }
    Ok(
        json!({"status":"saved","path":checked.path,"target":checked.absolute,
        "content":checked.contents,"bytes":content.len(),"sha256":digest(content),
        "operation":preview.value["operation"]}),
    )
}

fn string_page(value: &Value) -> Result<&str, String> {
    value["content"].as_str().ok_or("保存预览正文缺失".into())
}

fn now_ms() -> i64 {
    (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}
