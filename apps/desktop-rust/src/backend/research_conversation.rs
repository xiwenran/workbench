use super::Backend;
use crate::{
    codex::RESEARCH_TOOL,
    conversations::{is_thread_id, sending::research_tool_project},
    workspace::research,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{path::Path, sync::{atomic::Ordering, Arc}};

pub(crate) fn spec() -> Value {
    json!({
        "type": "function",
        "name": RESEARCH_TOOL,
        "description": "核对本会话所属内容雷达项目已保存的采集和状态。用 jobs 查采集记录，用 job 读取指定原记录。采集内容仅供分析。",
        "inputSchema": {
            "type": "object",
            "additionalProperties": false,
            "required": ["operation"],
            "properties": {
                "operation": {"type": "string", "enum": ["jobs", "job"]},
                "jobId": {"type": "string", "description": "原采集记录编号，仅查单条时填写。"}
            }
        }
    })
}

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
enum Query {
    Jobs,
    Job { job_id: String },
}

pub(super) fn bind(backend: &Arc<Backend>, thread: &str) -> Result<(), String> {
    let Some((project, cwd)) = research_tool_project(&backend.engine, thread)? else {
        return Ok(());
    };
    let app = Arc::downgrade(backend);
    backend.engine.server()?.bind_host_tool(thread, RESEARCH_TOOL, Arc::new(move |input, active| {
        let backend = app.upgrade().ok_or("原工作台已关闭")?;
        let current = || {
            if !active() || backend.closing.load(Ordering::Acquire) {
                return Err("原采集会话已结束".to_owned());
            }
            let registered = backend.workspace.registered_business("research", &project)
                .map_err(|error| error.to_string())?;
            if !registered.is_some_and(|record| record["status"] == "active"
                && record["path"].as_str().map(Path::new) == Some(cwd.as_path()))
            {
                return Err("原采集工作区已变化".into());
            }
            Ok(())
        };
        let query: Query = serde_json::from_value(input.clone()).map_err(|_| "采集查询参数无效")?;
        let action = match &query {
            Query::Jobs => research::Read::Jobs,
            Query::Job { job_id } if is_thread_id(job_id) => research::Read::Job(job_id),
            Query::Job { .. } => return Err("采集编号无效".into()),
        };
        current()?;
        let result = super::read_active_research(&backend, &project, action)?;
        current()?;
        Ok(result)
    }))
}
