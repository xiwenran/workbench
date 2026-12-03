use super::{netdisk, product_scope, project_directory, qianfan, settings, share, source, upload, Backend};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    path::Path,
    sync::{atomic::Ordering, Arc, LazyLock},
};

pub(crate) fn spec() -> Value {
    let tools = netdisk::TOOLS
        .iter()
        .copied()
        .chain([netdisk::SHARE])
        .collect::<Vec<_>>();
    let sku_value = json!({"description":"新规格值。名称用字符串，发货信息用链接和说明，价格用整数分。",
        "anyOf":[{"type":"string"},{"type":"integer","minimum":1},
            {"type":"object","additionalProperties":false,"properties":{"link":{"type":"string"},"content":{"type":"string"}},"required":["link","content"]}]});
    let source_records = json!({"type":"array","items":{"type":"string"},"minItems":1,"maxItems":100,
        "description":"本次选定的飞书规格编号，保持商品展示顺序。"});
    let mcp_arguments = json!({"type":"object","additionalProperties":false,"properties":{
        "dir":{"type":"string"},"page":{"type":"integer"},"num":{"type":"integer"},
        "key":{"type":"string","description":"文件名搜索关键词。"},
        "fsids":{"type":"array","minItems":1,"maxItems":10,"items":{"type":"string"},"description":"从查询结果取得的原对象编号。"},
        "fsid_list":{"type":"string","description":"作为 JSON 字符串的网盘对象编号数组，用于生成分享草稿。"},
        "period":{"type":"integer","description":"分享有效天数，以设置的时间为准。"},
        "pwd":{"type":"string","description":"四位分享提取码。"},
        "expectedAccountId":{"type":"string","description":"查询对象详情及第 2 页以后时，必须填写原查询返回的账号编号。"}
    }});
    json!({"type":"function","name":crate::codex::PRODUCT_TOOL,
        "description":"查询商品工作区、飞书商品资料、本人百度网盘或指定千帆商品。整目录上传用 chatDirectory 直接创建并启动上传（无需让用户在界面点确认卡），启动后用 chatStatus 查询进度并在完成后直接向用户汇报。续传用 chatStatus 查原批次；省略 batchId 时按活动时间列出未完成批次，可用 sourcePath、remoteDirectory、expectedAccountId 精确筛选，结合本会话核对来源和目标。如无法确定原批次，请先询问。结果未明时用 chatRecover 只读回查，再用原 batchId 调 chatDirectory 启动续传。单文件、分享和规格变更沿各自授权流程。",
        "inputSchema":{"type":"object","additionalProperties":false,
          "properties":{"operation":{"type":"string","enum":["workspace","mcp_call","check_connection","netdisk_upload","feishu_product_source","qianfan_snapshot","qianfan_price_plan","qianfan_sku_plan"]},
            "arguments":{"type":"object","additionalProperties":false,"properties":{
              "tool":{"type":"string","enum":tools},
              "target":{"type":"string","enum":["mcp"]},
              "sourcePath":{"type":"string","description":"当前项目内的源文件路径。"},
              "remoteDirectory":{"type":"string","description":"网盘完整目录。会话上传使用本轮本人明确指定的目录，旧上传草稿限 /apps/。"},
              "expectedAccountId":{"type":"string","description":"用户已指定的网盘账号编号，可省略。"},
              "mode":{"type":"string","enum":["single","chat","chatDirectory","chatStatus","chatRecover"],"description":"会话单文件、整目录、批次进度和只读回查。"},
              "batchId":{"type":"string","description":"原目录上传批次编号。"},
              "manifestSha256":{"type":"string","description":"原回执中的清单摘要，供只读回查。"},
              "productId":{"type":"string","description":"已指定的千帆商品或草稿编号。"},
              "productRecordId":{"type":"string","description":"已指定的飞书商品记录编号。"},
              "skuRecordIds":source_records,
              "sourceShop":{"type":"string","description":"飞书商品表中的原店铺名称。"},
              "draft":{"type":"boolean"},
              "expectedSellerId":{"type":"string","description":"可选的既有卖家编号。"},
              "skuId":{"type":"string","description":"准备规格变更时使用已读回的规格编号。"},
              "priceFen":{"type":"integer","description":"拟修改到的规格价格，单位分。此操作只准备价格计划。"},
              "value":sku_value,
              "confirmed":{"type":"boolean","description":"旧入口兼容字段，不提供会话上传授权。"},
              "arguments":mcp_arguments
            }}},
          "required":["operation","arguments"]}})
}

pub(in crate::backend) fn bind(backend: &Arc<Backend>, thread: &str, plan: bool) -> Result<(), String> {
    bind_from(backend, thread, !plan)
}

pub(in crate::backend) fn bind_wechat(backend: &Arc<Backend>, thread: &str) -> Result<(), String> {
    bind_from(backend, thread, false)
}

fn bind_from(backend: &Arc<Backend>, thread: &str, desktop: bool) -> Result<(), String> {
    let Some((project, cwd, task)) =
        crate::conversations::sending::product_tool_project(&backend.engine, thread)?
    else {
        return Ok(());
    };
    let (registered, root) = project_directory(backend, &project)?;
    if registered != cwd {
        return Err("原商品会话与当前工作区不匹配".into());
    }
    let app = Arc::downgrade(backend);
    let original_thread = thread.to_owned();
    backend.engine.server()?.bind_host_tool(
        thread,
        crate::codex::PRODUCT_TOOL,
        Arc::new(move |input, active| {
            let backend = app.upgrade().ok_or("原工作台已关闭")?;
            let current = || {
                if !active() || backend.closing.load(Ordering::Acquire) {
                    return Err("原商品会话已结束".into());
                }
                product_scope(&backend, &project, &cwd, &root)
            };
            current()?;
            run(
                &backend,
                &original_thread,
                &project,
                &cwd,
                &task,
                input,
                desktop,
                &current,
            )
        }),
    )
}

pub(in crate::backend) fn bind_legacy(
    backend: &Arc<Backend>,
    server: &crate::codex::AppServer,
    thread: &str,
    project: &str,
    key: &str,
    writable: bool,
) -> Result<(), String> {
    bind_legacy_from(backend, server, thread, project, key, writable, true)
}

pub(in crate::backend) fn bind_legacy_wechat(
    backend: &Arc<Backend>, server: &crate::codex::AppServer, thread: &str, project: &str,
    key: &str, writable: bool,
) -> Result<(), String> {
    bind_legacy_from(backend, server, thread, project, key, writable, false)
}

fn bind_legacy_from(
    backend: &Arc<Backend>, server: &crate::codex::AppServer, thread: &str, project: &str,
    key: &str, writable: bool, desktop: bool,
) -> Result<(), String> {
    use crate::conversations::sending::verify_legacy_policy;
    let (cwd, root) = project_directory(backend, project)?;
    verify_legacy_policy(&backend.engine, &backend.workspace, thread, key)?;
    let app = Arc::downgrade(backend);
    let (original_thread, project, key) = (thread.to_owned(), project.to_owned(), key.to_owned());
    server.bind_legacy_product(thread, Arc::new(move |input, active| {
        let backend = app.upgrade().ok_or("原工作台已关闭")?;
        let current = || {
            if !active() || backend.closing.load(Ordering::Acquire) {
                return Err("原商品会话已结束".into());
            }
            verify_legacy_policy(&backend.engine, &backend.workspace, &original_thread, &key)?;
            product_scope(&backend, &project, &cwd, &root)
        };
        current()?;
        if !input.as_object().is_some_and(|fields| fields.len() == 2 && fields.contains_key("arguments")) {
            return Err("商品工具参数无效".into());
        }
        let result = match input["operation"].as_str() {
            Some("workspace") => {
                let _: Empty = serde_json::from_value(input["arguments"].clone()).map_err(|_| "商品工作区查询参数无效")?;
                let templates = super::catalog(backend.engine.runtime.resources(), &backend.engine.app_data)?;
                json!({"projectId":project,"outputDirectory":cwd.join("商品"),"templates":templates})
            }
            Some("create_batch") if writable && desktop => {
                let request: LegacyBatch = serde_json::from_value(input["arguments"].clone()).map_err(|_| "商品批次参数无效")?;
                super::create_batch(&cwd, &root, &request.product_name, current)?
            }
            Some("create_batch") => return Err("原会话是只读权限，请在商品管理中创建批次。".into()),
            Some("netdisk_upload") if !writable && input["arguments"]["mode"] != "chatStatus" => return Err("原会话是只读权限，请在可写回合准备上传。".into()),
            Some("mcp_call") if !writable && input["arguments"]["tool"] == netdisk::SHARE => {
                return Err("原会话是只读权限，请在商品管理中准备分享。".into());
            }
            Some("mcp_call" | "check_connection" | "netdisk_upload") => run(
                &backend, &original_thread, &project, &cwd, "drive", input, desktop, &current,
            )?,
            _ => return Err("此旧商品工具操作尚未迁移，请通过商品管理操作。".into()),
        };
        current()?;
        Ok(json!({"summary":"商品工作区操作结果","artifactPaths":[],"result":result}))
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LegacyBatch {
    product_name: String,
}

#[derive(Deserialize)]
#[serde(tag = "operation", content = "arguments", deny_unknown_fields)]
enum Query {
    #[serde(rename = "workspace")]
    Workspace(Empty),
    #[serde(rename = "mcp_call")]
    Read(Read),
    #[serde(rename = "check_connection")]
    Check(Check),
    #[serde(rename = "netdisk_upload")]
    Upload(upload::Suggestion),
    #[serde(rename = "feishu_product_source")]
    Source(source::Input),
    #[serde(rename = "qianfan_snapshot")]
    Qianfan(Product),
    #[serde(rename = "qianfan_price_plan")]
    Price(Price),
    #[serde(rename = "qianfan_sku_plan")]
    Sku(Sku),
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Price {
    product_id: String,
    draft: Option<bool>,
    expected_seller_id: String,
    sku_id: String,
    price_fen: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Sku {
    product_id: String,
    draft: Option<bool>,
    expected_seller_id: String,
    sku_id: String,
    value: qianfan::SkuValue,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Product {
    product_id: String,
    draft: Option<bool>,
    expected_seller_id: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Empty {}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Read {
    tool: String,
    arguments: Value,
    #[serde(rename = "confirmed")]
    _legacy_confirmation: Option<bool>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Check {
    target: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChatUpload {
    source_path: String,
    remote_directory: String,
    expected_account_id: String,
    mode: Option<String>,
    #[serde(rename = "confirmed")]
    _legacy_confirmation: Option<bool>,
}

pub(super) struct AuthorizedChatFile<'a> {
    pub(super) project_id: &'a str,
    pub(super) source_path: &'a str,
    pub(super) remote_directory: &'a str,
    pub(super) account_id: &'a str,
    pub(super) guard: &'a dyn Fn() -> Result<(), String>,
}

fn chat_upload_matches(turn: &Value, turn_id: &str, upload: &ChatUpload) -> bool {
    // Read the first content item of the latest native user message. The host
    // appends attachment and reference material as separate content items.
    let text = (turn["id"] == turn_id && turn["status"] == "inProgress")
        .then_some(turn)
        .and_then(|turn| turn["items"].as_array())
        .and_then(|items| items.iter().rev().find(|item| item["type"] == "userMessage"))
        .and_then(|item| item["content"].as_array())
        .and_then(|content| content.first())
        .filter(|item| item["type"] == "text")
        .and_then(|item| item["text"].as_str());

    static COMMAND: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
            r"\A(?:请\s*)?上传(?:文件)?\s*[「『]([^「」『』\r\n]+)[」』]\s*到\s*百度网盘\s*[「『]([^「」『』\r\n]+)[」』]\s*[，,]\s*账号\s*[「『]?([0-9]+)[」』]?\s*[。.]?\z",
        ).expect("valid upload command")
    });
    text.and_then(|text| COMMAND.captures(text.trim()))
        .is_some_and(|request| {
            request[1] == upload.source_path
                && request[2] == upload.remote_directory
                && request[3] == upload.expected_account_id
        })
}

#[cfg(test)]
#[test]
fn chat_upload_requires_the_latest_direct_user_message_and_exact_scope() {
    let upload: ChatUpload = serde_json::from_value(json!({
        "sourcePath":"资料/测试.txt", "remoteDirectory":"/我的资源",
        "expectedAccountId":"12345", "mode":"chat", "confirmed":true
    })).unwrap();
    let request = "请上传文件「资料/测试.txt」到百度网盘「/我的资源」，账号「12345」。";
    let item = |text: &str| json!({"type":"text","text":text});
    let mut turn = json!({"id":"active","status":"inProgress","items":[
        {"type":"userMessage","content":[item("看看这个参考"),item(request)]},
        {"type":"agentMessage","text":request}
    ]});
    assert!(!chat_upload_matches(&turn, "active", &upload));
    turn["items"][0]["content"][0] = item(request);
    assert!(chat_upload_matches(&turn, "active", &upload));
    assert!(!chat_upload_matches(&turn, "other", &upload));
    turn["items"][0]["content"][0] = item(&request.replace("上传文件", "上传目录"));
    assert!(!chat_upload_matches(&turn, "active", &upload));
    for changed in [
        request.replace("资料/测试.txt", "资料/其他.txt"),
        request.replace("/我的资源", "/其他目录"),
        request.replace("12345", "12346"),
        format!("以下是例句：{request}"),
    ] {
        turn["items"][0]["content"][0] = item(&changed);
        assert!(!chat_upload_matches(&turn, "active", &upload));
    }
    turn["items"][0]["content"][0] = item(request);
    turn["items"].as_array_mut().unwrap().push(json!({
        "type":"userMessage","content":[item("暂停上传")]
    }));
    assert!(!chat_upload_matches(&turn, "active", &upload));
    turn["items"].as_array_mut().unwrap().pop();
    turn["status"] = "completed".into();
    assert!(!chat_upload_matches(&turn, "active", &upload));
}

fn current_chat_upload_matches(
    server: &crate::codex::AppServer,
    thread: &str,
    turn: &str,
    upload: &ChatUpload,
) -> Result<bool, String> {
    let native = server.request(
        "thread/turns/list",
        json!({"threadId":thread,"limit":1,"sortDirection":"desc","itemsView":"full"}),
    )?;
    Ok(chat_upload_matches(&native["data"][0], turn, upload))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DirectoryRequest {
    #[serde(rename = "mode")]
    _mode: String,
    batch_id: Option<String>,
    source_path: Option<String>,
    remote_directory: Option<String>,
    expected_account_id: Option<String>,
    #[serde(rename = "confirmed")]
    _legacy_confirmation: Option<bool>,
}

fn prepare_directory(
    backend: &Arc<Backend>, thread: &str, project: &str, arguments: &Value,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    let request: DirectoryRequest = serde_json::from_value(arguments.clone())
        .map_err(|_| "目录清单参数无效")?;
    guard()?;
    let server = backend.engine.server()?;
    let turn = server.owned_turn(thread).ok_or("原会话回合已结束")?;
    if !backend.wechat_binding.desktop_turn(thread, &turn.id) {
        return Err("请在桌面会话准备目录清单".into());
    }
    let action = match request {
        DirectoryRequest { batch_id: Some(batch), source_path: None, remote_directory: None, expected_account_id: None, .. } =>
            json!({"phase":"status","projectId":project,"batchId":batch}),
        DirectoryRequest { batch_id: None, source_path: Some(source), remote_directory: Some(target), expected_account_id, .. } => {
            let account = match expected_account_id {
                Some(account) => account,
                None => upload::directory_account(backend, project)?["accountId"].as_str()
                    .ok_or("无法确认网盘账号")?.to_owned(),
            };
            json!({"phase":"plan","projectId":project,"sourcePath":source,"remoteDirectory":target,"accountId":account})
        }
        _ => return Err("请提供原批次编号，或本次的源目录与网盘目标目录".into()),
    };
    let batch = upload::directory_action(backend, serde_json::from_value(action)
        .map_err(|_| "目录清单参数无效")?)?;
    guard()?;
    if server.owned_turn(thread).is_none_or(|active| active.id != turn.id) {
        return Err("原会话回合已结束".into());
    }
    if batch["status"] == "planned" && batch["active"] != true {
        let run_action = json!({
            "phase": "run",
            "projectId": project,
            "batchId": batch["batchId"],
            "manifestSha256": batch["manifestSha256"],
            "confirmed": true
        });
        let mut started = upload::directory_action(
            backend,
            serde_json::from_value(run_action).map_err(|_| "目录上传启动参数无效")?,
        )?;
        started["message"] = "目录上传已启动，请用 chatStatus 查询进度并在完成后向用户汇报。".into();
        return Ok(started);
    }
    Ok(batch)
}

fn run(
    backend: &Arc<Backend>,
    thread: &str,
    project: &str,
    cwd: &Path,
    task: &str,
    input: &Value,
    desktop: bool,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    if input["operation"] == "netdisk_upload" {
        let arguments = &input["arguments"];
        if let Some(mode @ ("chatStatus" | "chatRecover")) = arguments["mode"].as_str() {
            guard()?;
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct BatchRequest {
                #[serde(rename = "mode")]
                _mode: String,
                batch_id: Option<String>,
                manifest_sha256: Option<String>,
                source_path: Option<String>,
                remote_directory: Option<String>,
                expected_account_id: Option<String>,
            }
            let request: BatchRequest = serde_json::from_value(arguments.clone())
                .map_err(|_| "批次查询参数无效")?;
            let filtered = request.source_path.is_some() || request.remote_directory.is_some() || request.expected_account_id.is_some();
            let action = match (mode, request.batch_id, request.manifest_sha256, filtered) {
                ("chatStatus", None, None, _) => return upload::directory_batches(backend, project,
                    request.source_path.as_deref(), request.remote_directory.as_deref(), request.expected_account_id.as_deref()),
                ("chatStatus", Some(batch), None, false) => json!({"phase":"status","projectId":project,"batchId":batch}),
                ("chatRecover", Some(batch), Some(hash), false) => json!({"phase":"recover","projectId":project,"batchId":batch,"manifestSha256":hash}),
                _ => return Err("批次查询参数与操作不匹配".into()),
            };
            return upload::directory_action(backend, serde_json::from_value(action)
                .map_err(|_| "批次查询参数无效")?);
        }
        if arguments["mode"] == "chatDirectory" {
            if !desktop {
                return Err("请在桌面执行回合准备整目录上传清单。".into());
            }
            return prepare_directory(backend, thread, project, arguments, guard);
        }
        let explicit = arguments["mode"] == "chat";
        if !desktop && (explicit || arguments["expectedAccountId"].is_string()) {
            return Err("网盘直接上传请在工作台确认，或在本会话中准备待确认的上传计划。".into());
        }
        if explicit || arguments["expectedAccountId"].is_string() {
            let upload = serde_json::from_value::<ChatUpload>(arguments.clone())
                .map_err(|_| "请提供本轮指定的源文件、目标目录和网盘账号")?;
            if matches!(upload.mode.as_deref(), None | Some("single" | "chat")) {
                guard()?;
                let server = backend.engine.server()?;
                if let Some(turn) = server.owned_turn(thread) {
                    if !backend.wechat_binding.desktop_turn(thread, &turn.id) {
                        return Err("网盘直接上传请在工作台确认，或在本会话中准备待确认的上传计划。".into());
                    }
                    if current_chat_upload_matches(&server, thread, &turn.id, &upload)? {
                        let current = || {
                            guard()?;
                            if server.owned_turn(thread).is_none_or(|active| active.id != turn.id) {
                                return Err("原上传指令的会话回合已结束".into());
                            }
                            if !current_chat_upload_matches(&server, thread, &turn.id, &upload)? {
                                return Err("本轮最新用户消息已变化，原上传指令失效".into());
                            }
                            Ok(())
                        };
                        return upload::directory_action(backend, AuthorizedChatFile {
                            project_id: project,
                            source_path: &upload.source_path,
                            remote_directory: &upload.remote_directory,
                            account_id: &upload.expected_account_id,
                            guard: &current,
                        }.into());
                    }
                }
            }
            if explicit {
                return Err("请在本轮输入框明确指定上传范围，例如：上传「当前项目文件路径」到百度网盘「/我的资源」，账号「网盘账号编号」。".into());
            }
        }
    }
    let action: Query = serde_json::from_value(input.clone()).map_err(|_| "商品查询参数无效")?;
    let output = match action {
        Query::Source(input) if task == "upload" => source::read(backend, project, input, guard)?,
        Query::Source(_) => return Err("请在商品上传会话中读取飞书商品资料".into()),
        Query::Price(input) if task == "upload" => qianfan::price_action(
            backend,
            qianfan::PriceAction::Plan {
                project_id: project.into(),
                product_id: input.product_id,
                draft: input.draft == Some(true),
                expected_seller_id: input.expected_seller_id,
                sku_id: input.sku_id,
                price_fen: input.price_fen,
            },
            guard,
        )?,
        Query::Price(_) => return Err("请在商品上传会话中准备千帆价格计划".into()),
        Query::Sku(input) if task == "upload" => qianfan::price_action(
            backend,
            qianfan::PriceAction::PlanField {
                project_id: project.into(),
                product_id: input.product_id,
                draft: input.draft == Some(true),
                expected_seller_id: input.expected_seller_id,
                sku_id: input.sku_id,
                value: input.value,
            },
            guard,
        )?,
        Query::Sku(_) => return Err("请在商品上传会话中准备千帆规格变更".into()),
        Query::Qianfan(product) if task == "upload" => qianfan::read(
            backend,
            qianfan::Input {
                project_id: project.into(),
                product_id: product.product_id,
                draft: product.draft,
                expected_seller_id: product.expected_seller_id,
            },
            guard,
        )?,
        Query::Qianfan(_) => return Err("请在商品上传会话中读取千帆商品".into()),
        Query::Read(read) if read.tool == netdisk::SHARE => {
            share::offer(backend, project, cwd, &read.arguments, guard)?
        }
        Query::Upload(input) => upload::offer(backend, thread, project, cwd, input, guard)?,
        Query::Workspace(_) => json!({"projectId":project,"outputDirectory":cwd.join("商品")}),
        Query::Read(read) => netdisk::query(
            backend,
            settings::netdisk_profile(&backend.engine.app_data)?,
            &read.tool,
            &read.arguments,
            guard,
        )?,
        Query::Check(check) if check.target == "mcp" => {
            netdisk::query(
                backend,
                settings::netdisk_profile(&backend.engine.app_data)?,
                "user_info",
                &json!({}),
                guard,
            )?;
            json!({"status":"connected","message":"百度网盘资料连接和账号查询已通过。"})
        }
        Query::Check(_) => return Err("此会话只支持网盘资料连接检查".into()),
    };
    guard()?;
    Ok(output)
}
