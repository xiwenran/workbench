use super::{netdisk, product_scope, project_directory, qianfan, settings, share, source, upload, Backend};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    path::Path,
    sync::{atomic::Ordering, Arc},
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
        "description":"查询商品工作区、已配置的飞书商品资料、本人百度网盘或指定的千帆商品。上传、分享和规格变更只准备计划，实际执行须本人在商品管理核对并确认。",
        "inputSchema":{"type":"object","additionalProperties":false,
          "properties":{"operation":{"type":"string","enum":["workspace","mcp_call","check_connection","netdisk_upload","feishu_product_source","qianfan_snapshot","qianfan_price_plan","qianfan_sku_plan"]},
            "arguments":{"type":"object","additionalProperties":false,"properties":{
              "tool":{"type":"string","enum":tools},
              "target":{"type":"string","enum":["mcp"]},
              "sourcePath":{"type":"string","description":"当前项目内的源文件路径。"},
              "remoteDirectory":{"type":"string","description":"网盘 /apps/应用名/ 下的目标目录。"},
              "expectedAccountId":{"type":"string","description":"用户已指定的网盘账号编号，可省略。"},
              "mode":{"type":"string","enum":["single"]},
              "productId":{"type":"string","description":"已指定的千帆商品或草稿编号。"},
              "productRecordId":{"type":"string","description":"已指定的飞书商品记录编号。"},
              "skuRecordIds":source_records,
              "sourceShop":{"type":"string","description":"飞书商品表中的原店铺名称。"},
              "draft":{"type":"boolean"},
              "expectedSellerId":{"type":"string","description":"可选的既有卖家编号。"},
              "skuId":{"type":"string","description":"准备规格变更时使用已读回的规格编号。"},
              "priceFen":{"type":"integer","description":"拟修改到的规格价格，单位分。此操作只准备价格计划。"},
              "value":sku_value,
              "confirmed":{"type":"boolean","description":"旧入口兼容字段。上传仍须在商品界面确认。"},
              "arguments":mcp_arguments
            }}},
          "required":["operation","arguments"]}})
}

pub(in crate::backend) fn bind(backend: &Arc<Backend>, thread: &str) -> Result<(), String> {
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
            Some("create_batch") if writable => {
                let request: LegacyBatch = serde_json::from_value(input["arguments"].clone()).map_err(|_| "商品批次参数无效")?;
                super::create_batch(&cwd, &root, &request.product_name, current)?
            }
            Some("create_batch") => return Err("原会话是只读权限，请在商品管理中创建批次。".into()),
            Some("netdisk_upload") if !writable => return Err("原会话是只读权限，请在商品管理中准备上传。".into()),
            Some("mcp_call") if !writable && input["arguments"]["tool"] == netdisk::SHARE => {
                return Err("原会话是只读权限，请在商品管理中准备分享。".into());
            }
            Some("mcp_call" | "check_connection" | "netdisk_upload") => run(
                &backend, &original_thread, &project, &cwd, "drive", input, &current,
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

fn run(
    backend: &Backend,
    thread: &str,
    project: &str,
    cwd: &Path,
    task: &str,
    input: &Value,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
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
