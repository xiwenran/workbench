use super::{netdisk, product_scope, project_directory, settings, Backend};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    path::Path,
    sync::{atomic::Ordering, Arc},
};

pub(crate) fn spec() -> Value {
    json!({"type":"function","name":crate::codex::PRODUCT_TOOL,
        "description":"查询商品工作区、核对本人百度网盘账号、读取容量与目录、搜索文件名并核对对象详情。",
        "inputSchema":{"type":"object","additionalProperties":false,
          "properties":{"operation":{"type":"string","enum":["workspace","mcp_call","check_connection"]},
            "arguments":{"type":"object","additionalProperties":false,"properties":{
              "tool":{"type":"string","enum":netdisk::TOOLS},
              "target":{"type":"string","enum":["mcp"]},
              "arguments":{"type":"object","additionalProperties":false,"properties":{
                "dir":{"type":"string"},"page":{"type":"integer"},"num":{"type":"integer"},
                "key":{"type":"string","description":"文件名搜索关键词。"},
                "fsids":{"type":"array","minItems":1,"maxItems":10,"items":{"type":"string"},"description":"从查询结果取得的原对象编号。"},
                "expectedAccountId":{"type":"string","description":"查询对象详情及第 2 页以后时，必须填写原查询返回的账号编号。"}
              }}
            }}},
          "required":["operation","arguments"]}})
}

pub(in crate::backend) fn bind(backend: &Arc<Backend>, thread: &str) -> Result<(), String> {
    let Some((project, cwd)) =
        crate::conversations::sending::product_tool_project(&backend.engine, thread)?
    else {
        return Ok(());
    };
    let (registered, root) = project_directory(backend, &project)?;
    if registered != cwd {
        return Err("原商品会话与当前工作区不匹配".into());
    }
    let app = Arc::downgrade(backend);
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
            run(&backend, &project, &cwd, input, &current)
        }),
    )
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
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Empty {}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Read {
    tool: String,
    arguments: Value,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Check {
    target: String,
}

fn run(
    backend: &Backend,
    project: &str,
    cwd: &Path,
    input: &Value,
    guard: &impl Fn() -> Result<(), String>,
) -> Result<Value, String> {
    let action: Query = serde_json::from_value(input.clone()).map_err(|_| "商品查询参数无效")?;
    let output = match action {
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
