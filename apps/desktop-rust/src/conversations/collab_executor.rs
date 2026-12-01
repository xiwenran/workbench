use super::{index, is_thread_id, process, recovery, sending};
use crate::{
    backend::Engine,
    codex::AppServer,
    file_identity::{identify, matches_directory, open_read_only, Identity},
    workspace::{write_json, Workspace},
};
use serde_json::{json, Value};
use std::{
    collections::BTreeSet,
    fs,
    io::{BufRead, BufReader, ErrorKind, Read},
    path::{Component, Path},
    sync::Arc,
};

const QUESTION: &str = "item/tool/requestUserInput";
const MAX_RECORD_BYTES: u64 = 16 * 1024 * 1024;

pub(crate) struct Sent {
    pub(crate) turn_id: String,
    pub(crate) new_turn: bool,
    pub(crate) previous_turn: Value,
}

pub(crate) fn controller(
    engine: &Engine,
    workspace: &Workspace,
    id: &str,
) -> Result<Value, String> {
    let link = controller_link(engine, workspace, id)?;
    let server = engine.server()?;
    linked_thread(&server, id, &link, &link["provider"])?;
    Ok(link)
}

fn controller_link(engine: &Engine, workspace: &Workspace, id: &str) -> Result<Value, String> {
    let link = unique_link(engine, id)?;
    let continuation = &link["controllerContinuation"];
    if !is_thread_id(id)
        || ![
            "hostTask",
            "preparation",
            "chatAnalysis",
            "collaboration",
            "taskId",
            "workflowKind",
            "continuousWorkflow",
            "goalOwned",
            "rustPublishingTool",
            "rustProductTool",
            "rustMobileTool",
        ]
        .iter()
        .all(|key| matches!(link[*key], Value::Null | Value::Bool(false)))
        || (!continuation.is_null() && continuation["state"] != "active")
    {
        return Err("当前会话没有独立协作入口".into());
    }
    registered_project(workspace, &link)?;
    Ok(link)
}

fn unique_link(engine: &Engine, id: &str) -> Result<Value, String> {
    let mut matched = index::records(engine)?
        .into_iter()
        .filter(|link| link["threadId"] == id);
    let link = matched.next().ok_or("协作会话尚未登记")?;
    if matched.next().is_some() {
        return Err("协作会话登记存在重复身份".into());
    }
    Ok(link)
}

fn registered_project(workspace: &Workspace, record: &Value) -> Result<(), String> {
    let path = cwd(record)?;
    if dunce::canonicalize(path).ok().as_deref() != Some(path) || !path.is_dir() {
        return Err("协作项目目录已变化".into());
    }
    let project = record["projectId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or("协作须在已登记的项目内进行")?;
    if !workspace
        .projects()
        .map_err(|e| e.to_string())?
        .iter()
        .any(|item| {
            item["id"] == project
                && item["path"]
                    .as_str()
                    .and_then(|path| dunce::canonicalize(path).ok())
                    .as_deref()
                    == Some(path)
        })
    {
        return Err("协作项目与工作目录不匹配".into());
    }
    Ok(())
}

fn cwd(record: &Value) -> Result<&Path, String> {
    record["cwd"]
        .as_str()
        .map(Path::new)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| "协作工作目录无效".into())
}

fn linked_thread(
    server: &AppServer,
    id: &str,
    link: &Value,
    provider: &Value,
) -> Result<Value, String> {
    let thread = sending::read_linked_thread(server, id, link)?;
    let expected = provider.as_str().unwrap_or("openai");
    if thread["modelProvider"] != expected {
        return Err("协作原生会话服务与登记不匹配".into());
    }
    Ok(thread)
}

fn file_declarations(task: &Value) -> Result<BTreeSet<String>, String> {
    let mut files = BTreeSet::new();
    let raw = task["contract"]["writableFiles"]
        .as_array()
        .ok_or("缺少协作文件范围")?;
    for value in raw {
        let name = value.as_str().ok_or("协作文件路径无效")?;
        if !files.insert(name.to_owned()) {
            return Err("协作文件范围包含重复路径".into());
        }
    }
    Ok(files)
}

fn contract_files(task: &Value) -> Result<BTreeSet<String>, String> {
    let project = cwd(task)?;
    let files = file_declarations(task)?;
    for name in &files {
        let path = Path::new(name);
        let parent = path.parent().ok_or("协作文件路径无效")?;
        let relative = path.strip_prefix(project).map_err(|_| "协作文件范围越界")?;
        if relative.as_os_str().is_empty()
            || relative.components().any(protected_component)
            || !dunce::canonicalize(parent)
                .is_ok_and(|resolved| resolved.as_os_str() == parent.as_os_str())
            || parent
                .join(path.file_name().ok_or("协作文件路径无效")?)
                .as_os_str()
                != path.as_os_str()
        {
            return Err("协作文件范围越界或属于保护路径".into());
        }
        match fs::symlink_metadata(path) {
            Ok(meta)
                if meta.is_file()
                    && dunce::canonicalize(path).ok().as_deref() == Some(path)
                    && open_read_only(path)
                        .and_then(|file| identify(&file))
                        .is_ok_and(|id| id.links == 1) => {}
            Err(err) if err.kind() == ErrorKind::NotFound => {}
            _ => return Err("协作文件须是原目录内无链接的普通文件".into()),
        }
    }
    Ok(files)
}

fn protected_component(component: Component<'_>) -> bool {
    let Component::Normal(name) = component else {
        return true;
    };
    let Some(name) = name.to_str() else {
        return true;
    };
    let name = name.to_ascii_lowercase();
    name.contains([':', '\\', '*', '?', '[', ']'])
        || name.ends_with([' ', '.'])
        || name.starts_with(".env")
        || name.ends_with(".key")
        || name.ends_with(".pem")
        || name.contains("credentials")
        || name.contains("secrets")
        || matches!(
            name.as_str(),
            ".ssh" | ".git" | ".codex" | ".claude" | ".agents" | ".aws" | "token" | "tokens"
        )
}

struct Policy<'a> {
    cwd: &'a str,
    files: BTreeSet<String>,
    read_only_paths: BTreeSet<String>,
    profile_id: String,
    execution: &'a Value,
}

impl Policy<'_> {
    fn permissions(&self) -> &str {
        if self.files.is_empty() {
            ":read-only"
        } else {
            &self.profile_id
        }
    }

    fn environment(&self) -> Value {
        json!([{"environmentId":"local","cwd":self.cwd,"runtimeWorkspaceRoots":[self.cwd]}])
    }

    fn session_params(&self, engine: &Engine, server: &AppServer) -> Result<Value, String> {
        let effective =
            server.request("config/read", json!({"cwd":self.cwd,"includeLayers":true}))?;
        let mut config = recovery::recovery_config(server, &effective["config"], true)?;
        // Native shell and apply_patch remain sandboxed. Host tools and project hooks stay disabled.
        for name in [
            "shell_tool",
            "unified_exec",
            "apply_patch_freeform",
            "view_image",
        ] {
            config
                .as_object_mut()
                .expect("config object")
                .remove(&format!("features.{name}"));
        }
        config["features.multi_agent_v2_dynamic_tools"] = false.into();
        if self.execution["provider"] == "deepseek" {
            let provider = crate::backend::ai_providers::deepseek_thread_config(&engine.app_data)?;
            config
                .as_object_mut()
                .expect("config object")
                .extend(provider.as_object().ok_or("协作执行服务配置无效")?.clone());
        }
        config["model_reasoning_effort"] = self.execution["effort"].clone();
        if !self.files.is_empty() {
            let mut filesystem = self
                .files
                .iter()
                .map(|file| (file.clone(), json!("write")))
                .collect::<serde_json::Map<_, _>>();
            filesystem.extend(
                self.read_only_paths
                    .iter()
                    .map(|path| (path.clone(), json!("read"))),
            );
            config["default_permissions"] = json!(self.profile_id);
            config["permissions"] = json!({(&self.profile_id):{
                "extends":":read-only","filesystem":filesystem,"network":{"enabled":false}
            }});
        }
        Ok(
            json!({"cwd":self.cwd,"model":self.execution["model"],"modelProvider":self.execution["provider"],
            "approvalPolicy":"never","approvalsReviewer":"user","environments":self.environment(),
            "permissions":self.permissions(),"config":config}),
        )
    }

    fn turn_params(&self, thread: &str, text: &str) -> Value {
        json!({"threadId":thread,"model":self.execution["model"],"effort":self.execution["effort"],
            "approvalPolicy":"never","approvalsReviewer":"user","environments":self.environment(),
            "permissions":self.permissions(),"input":native_input(text)})
    }

    fn check_sandbox(&self, sandbox: &Value, context: bool) -> Result<(), String> {
        let fields = if context {
            [
                "network_access",
                "writable_roots",
                "exclude_tmpdir_env_var",
                "exclude_slash_tmp",
            ]
        } else {
            [
                "networkAccess",
                "writableRoots",
                "excludeTmpdirEnvVar",
                "excludeSlashTmp",
            ]
        };
        let read_only = matches!(sandbox["type"].as_str(), Some("readOnly" | "read-only"));
        let workspace_write = matches!(
            sandbox["type"].as_str(),
            Some("workspaceWrite" | "workspace-write")
        );
        let valid_scope = if self.files.is_empty() {
            read_only
        } else {
            let roots = &sandbox[fields[1]];
            // Codex projects the current workspace root implicitly in the legacy
            // sandbox shape. The managed turn profile supplies the exact path.
            let implicit_project_root = self.files.len() == 1
                && self.files.contains(self.cwd)
                && (roots.as_array().is_some_and(Vec::is_empty) || context && roots.is_null());
            workspace_write
                && (exact_roots(roots, &self.files) || implicit_project_root)
                && sandbox[fields[2]] == true
                && sandbox[fields[3]] == true
        };
        // A legacy read-only context omitted the network field. The native session must still
        // report it explicitly, and workspace-write contexts must report it in both places.
        let network = sandbox
            .get(fields[0])
            .or_else(|| context.then(|| sandbox.get("networkAccess")).flatten());
        if !valid_scope
            || sandbox["networkAccess"] == true
            || sandbox["network_access"] == true
            || network != Some(&Value::Bool(false)) && !(context && read_only && network.is_none())
        {
            return Err("协作执行的原生文件或网络权限与合同不符".into());
        }
        Ok(())
    }

    fn check_session(&self, response: &Value, thread: &str) -> Result<(), String> {
        let native = &response["thread"];
        let environment = native["environments"]
            .as_array()
            .filter(|items| items.len() == 1)
            .map(|items| &items[0])
            .ok_or("协作执行未绑定唯一的本地环境")?;
        if !is_thread_id(thread)
            || native["id"] != thread
            || native["cwd"] != self.cwd
            || native["modelProvider"] != self.execution["provider"]
            || response["model"] != self.execution["model"]
            || response["reasoningEffort"] != self.execution["effort"]
            || response["approvalPolicy"] != "never"
            || response["approvalsReviewer"] != "user"
            || environment["environmentId"] != "local"
            || environment["cwd"] != self.cwd
            || environment["runtimeWorkspaceRoots"] != json!([self.cwd])
            || response["activePermissionProfile"]["id"] != self.permissions()
            || (!self.files.is_empty()
                && response["activePermissionProfile"]["extends"] != ":read-only")
        {
            return Err("协作执行的原生身份、模型或审批与合同不符".into());
        }
        self.check_sandbox(&response["sandbox"], false)
    }

    fn check_context(&self, context: &Value) -> Result<(), String> {
        if context["cwd"] != self.cwd
            || context["model"] != self.execution["model"]
            || context["effort"] != self.execution["effort"]
            || context["approval_policy"] != "never"
            || (!context["approvals_reviewer"].is_null() && context["approvals_reviewer"] != "user")
        {
            return Err("协作实际回合的目录、档位或审批未核实".into());
        }
        let active = &context["active_permission_profile"];
        if !active.is_null()
            && (active["id"] != self.permissions()
                || (!self.files.is_empty() && active["extends"] != ":read-only"))
        {
            return Err("协作实际回合的权限配置已变化".into());
        }
        let profile = &context["permission_profile"];
        let project_write = self.files.len() == 1 && self.files.contains(self.cwd);
        if project_write && profile.is_null() {
            return Err("接续主控的项目写入缺少原生权限记录".into());
        }
        if !profile.is_null()
            && (profile["type"] != "managed"
                || profile["network"] != "restricted"
                || profile["file_system"]["type"] != "restricted"
                || !self.check_write_entries(&profile["file_system"]["entries"]))
        {
            return Err("协作实际回合的管理权限与合同不符".into());
        }
        let filesystem = &context["file_system_sandbox_policy"];
        if !filesystem.is_null()
            && (filesystem["kind"] != "restricted"
                || !self.check_write_entries(&filesystem["entries"]))
        {
            return Err("协作实际回合的文件系统权限与合同不符".into());
        }
        self.check_sandbox(&context["sandbox_policy"], true)
    }

    fn check_write_entries(&self, entries: &Value) -> bool {
        let Some(entries) = entries.as_array() else {
            return false;
        };
        let mut writable = BTreeSet::new();
        let mut read_only = BTreeSet::new();
        for entry in entries {
            match entry["access"].as_str() {
                Some("read" | "deny") => {
                    if entry["path"]["type"] == "path" {
                        if let Some(path) = entry["path"]["path"].as_str() {
                            read_only.insert(path);
                        }
                    }
                }
                Some("write") if entry["path"]["type"] == "path" => {
                    let Some(path) = entry["path"]["path"].as_str() else {
                        return false;
                    };
                    if !writable.insert(path) {
                        return false;
                    }
                }
                _ => return false,
            }
        }
        self.read_only_paths
            .iter()
            .all(|path| read_only.contains(path.as_str()))
            && writable
                .into_iter()
                .eq(self.files.iter().map(String::as_str))
    }
}

fn exact_roots(raw: &Value, expected: &BTreeSet<String>) -> bool {
    let Some(roots) = raw.as_array().filter(|roots| roots.len() == expected.len()) else {
        return false;
    };
    roots
        .iter()
        .map(Value::as_str)
        .collect::<Option<BTreeSet<_>>>()
        .is_some_and(|roots| roots.into_iter().eq(expected.iter().map(String::as_str)))
}

fn no_external_tools(server: &AppServer, thread: &str) -> Result<(), String> {
    let tools = server.request(
        "mcpServerStatus/list",
        json!({"threadId":thread,"detail":"full"}),
    )?;
    if !tools["nextCursor"].is_null()
        || !tools["data"].as_array().is_some_and(|items| {
            items.iter().all(|item| {
                item["tools"]
                    .as_object()
                    .is_some_and(|tools| tools.is_empty())
                    && item["resources"].as_array().is_none_or(Vec::is_empty)
                    && item["resourceTemplates"]
                        .as_array()
                        .is_none_or(Vec::is_empty)
            })
        })
    {
        return Err("协作执行末端仍有外部工具入口".into());
    }
    Ok(())
}

fn native_input(text: &str) -> Value {
    json!([{"type":"text","text":text,"text_elements":[]}])
}

fn latest_turn(server: &AppServer, thread: &str) -> Result<Value, String> {
    let mut result = server.request(
        "thread/turns/list",
        json!({"threadId":thread,"limit":1,"sortDirection":"desc","itemsView":"full"}),
    )?;
    let turns = result["data"]
        .as_array_mut()
        .ok_or("协作原生回合列表格式无效")?;
    Ok(turns.first_mut().map(Value::take).unwrap_or(Value::Null))
}

fn turn_id(turn: &Value) -> Result<&str, String> {
    turn["id"]
        .as_str()
        .filter(|id| process::valid_turn_id(id))
        .ok_or_else(|| "原生引擎未返回有效协作回合编号".into())
}

fn terminal(turn: &Value) -> bool {
    matches!(
        turn["status"].as_str(),
        Some("completed" | "failed" | "interrupted" | "cancelled")
    )
}

fn read_context(engine: &Engine, thread: &Value, turn: &str) -> Result<Option<Value>, String> {
    read_context_at(engine, thread, turn, false)
}

fn read_context_at(
    engine: &Engine,
    thread: &Value,
    turn: &str,
    require_logged_environment: bool,
) -> Result<Option<Value>, String> {
    let id = thread["id"]
        .as_str()
        .filter(|id| is_thread_id(id))
        .ok_or("协作原生会话编号无效")?;
    let directory = thread["cwd"].as_str().ok_or("协作执行目录缺失")?;
    let path = Path::new(thread["path"].as_str().ok_or("协作原生记录路径缺失")?);
    let root = engine.codex_home.join("sessions");
    let (file, identity) =
        recovery::open_rollout(&root, path, id).ok_or("协作记录不属于工作台独立运行目录")?;
    let len = file.metadata().map_err(|_| "协作原生记录不可用")?.len();
    if len == 0 {
        return Ok(None);
    }
    let mut log = BufReader::new(file.take(len));
    let session =
        recovery::rollout_payload(&mut log, id, directory).ok_or("协作原生记录归属不符")?;
    if require_logged_environment
        && (session["runtime_workspace_roots"] != json!([directory])
            || session["model_provider"] != thread["modelProvider"])
    {
        return Err("保存的协作执行环境与合同不符".into());
    }
    let mut line = Vec::new();
    let mut context = None;
    loop {
        line.clear();
        if (&mut log)
            .take(MAX_RECORD_BYTES + 1)
            .read_until(b'\n', &mut line)
            .map_err(|_| "协作原生记录读取失败")?
            == 0
        {
            break;
        }
        if line.len() as u64 > MAX_RECORD_BYTES {
            return Err("协作原生单条记录过大".into());
        }
        if line.last() != Some(&b'\n') {
            break;
        }
        let row: Value = serde_json::from_slice(&line).map_err(|_| "协作原生记录格式无效")?;
        if row["type"] == "session_meta"
            && (row["payload"]["id"] != id || row["payload"]["cwd"] != directory)
        {
            return Err("协作原生记录归属不符".into());
        }
        if row["type"] == "turn_context" && row["payload"]["turn_id"] == turn {
            context = Some(row["payload"].clone());
        }
    }
    let (current, actual) = recovery::open_rollout(&root, path, id).ok_or("协作原生记录已变化")?;
    if actual != identity || current.metadata().map_err(|_| "协作原生记录不可用")?.len() < len
    {
        return Err("协作原生记录在核对期间发生变化".into());
    }
    Ok(context)
}

fn polled_context(
    engine: &Engine,
    server: &AppServer,
    id: &str,
    link: &Value,
    turn: &str,
    wait: bool,
) -> Result<Value, String> {
    for attempt in 0..=20 {
        match linked_thread(server, id, link, &link["provider"]) {
            Ok(thread) => {
                let unloaded = thread["environments"].is_null()
                    && (thread["status"] == "notLoaded" || thread["status"]["type"] == "notLoaded");
                if !unloaded {
                    let environment = thread["environments"].as_array().filter(|items| items.len() == 1)
                        .map(|items| &items[0]).ok_or("协作实际回合未绑定唯一的本地环境")?;
                    if environment["environmentId"] != "local" || environment["cwd"] != link["cwd"]
                        || environment["runtimeWorkspaceRoots"] != json!([link["cwd"]])
                    {
                        return Err("协作实际回合的执行环境与合同不符".into());
                    }
                }
                if let Some(context) = read_context_at(engine, &thread, turn, unloaded)? {
                    recovery::verify_history_tools(engine, &thread, link)?;
                    return Ok(context);
                }
            }
            Err(error) if wait && error.starts_with("Codex -32603: failed to read thread: thread-store internal error: failed to read session metadata ")
                && error.ends_with(" is empty") => {}
            Err(error) => return Err(error),
        }
        if !wait || attempt == 20 {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
    Err("协作实际回合身份尚未核实".into())
}

fn known_execution(link: &Value, task: &Value) -> bool {
    let current = &task["execution"];
    let recorded = &link["collaborationExecution"];
    ["provider", "model", "effort"].iter().all(|key| {
        recorded[*key]
            .as_str()
            .is_some_and(|value| current[*key] == value)
    })
}

fn executor_link(engine: &Engine, task: &Value, require_directory: bool) -> Result<Value, String> {
    let id = task["executorThreadId"]
        .as_str()
        .filter(|id| is_thread_id(id))
        .ok_or("协作原生会话回执尚不完整")?;
    let mut link = unique_link(engine, id)?;
    let legacy = [
        "collaborationExecution",
        "collaborationFiles",
        "collaborationDirectory",
    ]
    .iter()
    .all(|key| link[*key].is_null());
    if link["collaboration"]["kind"] != "independent"
        || link["collaboration"]["role"] != "executor"
        || link["collaboration"]["taskId"] != task["taskId"]
        || link["cwd"] != task["cwd"]
        || link["projectId"] != task["projectId"]
        || link["provider"] != task["execution"]["provider"]
        || (!legacy
            && (!known_execution(&link, task)
                || link["collaborationFiles"] != task["contract"]["writableFiles"]))
    {
        return Err("协作执行会话归属或执行权限不匹配".into());
    }
    if require_directory && legacy {
        // The legacy ledger has no pinned directory identity. The caller must still
        // verify the materialized native turn and its exact effective policy.
        link["collaborationDirectory"] = json!(directory_identity(&link)?);
    }
    if require_directory {
        verify_directory(&link)?;
    }
    Ok(link)
}

fn verify_directory(link: &Value) -> Result<(), String> {
    let identity: Identity = serde_json::from_value(link["collaborationDirectory"].clone())
        .map_err(|_| "协作工作目录身份未登记")?;
    if !matches_directory(cwd(link)?, &identity) {
        return Err("协作工作目录已变化".into());
    }
    Ok(())
}

fn store_link(engine: &Engine, link: Value) -> Result<(), String> {
    let mut records = index::records(engine)?;
    if records
        .iter()
        .any(|record| record["threadId"] == link["threadId"])
    {
        return Err("协作原生会话编号已经登记".into());
    }
    records.push(link);
    write_json(
        &engine
            .app_data
            .join("codex-managed-conversation-links.json"),
        &json!(records),
    )
    .map_err(|e| e.to_string())
}

fn directory_identity(record: &Value) -> Result<Identity, String> {
    open_read_only(cwd(record)?)
        .and_then(|file| identify(&file))
        .map_err(|_| "无法确认协作项目目录身份".into())
}

fn parent_write_verified(
    engine: &Engine,
    server: &AppServer,
    thread: &Value,
    parent: &Value,
    targets: &BTreeSet<String>,
) -> Result<(), String> {
    if parent["rustReadOnly"] == true
        || parent["controllerContinuation"].is_object()
            && parent["controllerContinuation"]["writable"] != true
    {
        return Err("原主控没有已核实的项目写入权限".into());
    }
    let directory = cwd(parent)?;
    if !parent["rustWorkspaceWrite"].is_null() {
        let identity = serde_json::from_value(parent["rustWorkspaceWrite"].clone())
            .map_err(|_| "原主控工作目录身份无效")?;
        if !matches_directory(directory, &identity) {
            return Err("原主控工作目录已变化".into());
        }
    }
    let id = thread["id"].as_str().ok_or("原主控会话编号无效")?;
    let turn = latest_turn(server, id)?;
    let context =
        read_context(engine, thread, turn_id(&turn)?)?.ok_or("原主控写入权限缺少原生记录")?;
    let sandbox = &context["sandbox_policy"];
    let roots = sandbox
        .get("writable_roots")
        .unwrap_or(&sandbox["writableRoots"]);
    let profile = &context["permission_profile"];
    let within_project = |root: &str| Path::new(root).is_absolute() && directory.starts_with(root);
    let actual_entries = &profile["file_system"]["entries"];
    let actual_project = profile["type"] == "managed"
        && profile["file_system"]["type"] == "restricted"
        && actual_entries.as_array().is_some_and(|entries| {
            entries.iter().any(|entry| {
                entry["access"] == "write"
                    && entry["path"]["type"] == "path"
                    && entry["path"]["path"].as_str().is_some_and(within_project)
            })
        });
    let declared_project = roots.as_array().is_some_and(|roots| {
        roots
            .iter()
            .any(|root| root.as_str().is_some_and(within_project))
    });
    if !matches!(
        sandbox["type"].as_str(),
        Some("workspace-write" | "workspaceWrite")
    ) || !(actual_project || profile.is_null() && declared_project)
    {
        return Err("原主控没有已核实的项目写入权限".into());
    }
    for entry in actual_entries.as_array().into_iter().flatten() {
        if matches!(entry["access"].as_str(), Some("read" | "deny"))
            && entry["path"]["type"] == "path"
            && entry["path"]["path"].as_str().is_some_and(|restricted| {
                targets
                    .iter()
                    .any(|target| Path::new(target).starts_with(restricted))
            })
        {
            return Err("原主控的原生权限禁止写入合同中的文件".into());
        }
    }
    Ok(())
}

fn bound_policy<'a>(task: &'a Value, files: BTreeSet<String>) -> Result<Policy<'a>, String> {
    let id = task["taskId"]
        .as_str()
        .filter(|id| is_thread_id(id))
        .ok_or("协作任务编号无效")?;
    let execution = &task["execution"];
    let known = match execution["provider"].as_str() {
        Some("openai") => execution["model"] == "gpt-6.2-sol" && execution["effort"] == "medium",
        #[cfg(test)]
        Some("fixture") => execution["model"] == "gpt-6.2-sol" && execution["effort"] == "medium",
        Some("deepseek") => {
            execution["model"]
                .as_str()
                .is_some_and(crate::backend::ai_providers::is_deepseek_model)
                && execution["effort"]
                    .as_str()
                    .is_some_and(|effort| !effort.is_empty())
        }
        _ => false,
    };
    if !known {
        return Err("协作执行服务或档位未核实".into());
    }
    Ok(Policy {
        cwd: task["cwd"].as_str().ok_or("协作目录无效")?,
        files,
        read_only_paths: BTreeSet::new(),
        profile_id: format!("tuyan-collaboration-{id}"),
        execution,
    })
}

pub(crate) fn start(
    engine: &Engine,
    workspace: &Workspace,
    owner: &str,
    task: &Value,
    continuation: Option<&str>,
    created: impl FnOnce(&str, &Value) -> Result<(), String>,
) -> Result<String, String> {
    let parent = controller_link(engine, workspace, owner)?;
    if task["controllerThreadId"] != owner
        || parent["cwd"] != task["cwd"]
        || parent["projectId"] != task["projectId"]
    {
        return Err("协作合同不属于当前主控项目".into());
    }
    let server = engine.server()?;
    let thread = linked_thread(&server, owner, &parent, &parent["provider"])?;
    let files = contract_files(task)?;
    if !files.is_empty() {
        parent_write_verified(engine, &server, &thread, &parent, &files)?;
    }
    let directory = directory_identity(task)?;
    let execution = match parent["provider"].as_str().unwrap_or("openai") {
        "openai" => json!({"model":"gpt-6.2-sol","effort":"medium","provider":"openai"}),
        #[cfg(test)]
        "fixture" => json!({"model":"gpt-6.2-sol","effort":"medium","provider":"fixture"}),
        "deepseek" => {
            let turn = latest_turn(&server, owner)?;
            let context = read_context(engine, &thread, turn_id(&turn)?)?
                .ok_or("原主控执行档位缺少原生记录")?;
            if context["model"].as_str().is_none_or(str::is_empty)
                || context["effort"].as_str().is_none_or(str::is_empty)
            {
                return Err("原主控执行档位尚未核实".into());
            }
            json!({"model":context["model"],"effort":context["effort"],"provider":"deepseek"})
        }
        _ => return Err("独立协作尚无此会话服务的固定配置".into()),
    };
    let mut bound = task.clone();
    bound["execution"] = execution.clone();
    let policy = bound_policy(&bound, files)?;
    let mut params = policy.session_params(engine, &server)?;
    params["allowProviderModelFallback"] = false.into();
    params["historyMode"] = "paginated".into();
    params["dynamicTools"] = json!([]);
    params["developerInstructions"] = format!(
        "工作台独立协作执行末端。按固定合同完成工作，同范围补充由主控送达。只写合同列出的文件。需要补充信息时提问并等待。网络和权限提升关闭。禁止再次派任务、删除文件或更改 Git 历史和远端。合同：{}",
        task["contract"]).into();
    if !matches_directory(cwd(task)?, &directory) {
        return Err("协作工作目录已变化".into());
    }
    let response = server.request("thread/start", params)?;
    let id = response["thread"]["id"]
        .as_str()
        .filter(|id| is_thread_id(id) && *id != owner)
        .ok_or("协作新会话身份无效")?;
    let created_at = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .map_err(|error| error.to_string())?;
    let link = json!({"threadId":id,"cwd":task["cwd"],"provider":execution["provider"],
        "projectId":task["projectId"],"createdAt":created_at,"collaborationExecution":execution,
        "collaborationDirectory":directory,"collaborationFiles":task["contract"]["writableFiles"],
        "collaboration":{"kind":"independent","taskId":task["taskId"],"role":"executor"}});
    store_link(engine, link.clone())?;
    created(id, &execution)?;
    policy.check_session(&response, id)?;
    no_external_tools(&server, id)?;
    verify_directory(&link)?;
    if contract_files(task)? != policy.files {
        return Err("协作文件范围已变化".into());
    }
    let content = continuation
        .or_else(|| task["contract"]["goal"].as_str())
        .ok_or("协作目标缺失")?;
    begin_turn(&server, &policy, id, content)
}

fn begin_turn(
    server: &AppServer,
    policy: &Policy<'_>,
    id: &str,
    text: &str,
) -> Result<String, String> {
    let response = server.request("turn/start", policy.turn_params(id, text))?;
    let turn = turn_id(&response["turn"])?;
    server.track_turn(id, turn, true);
    Ok(turn.to_owned())
}

fn verified_execution(
    engine: &Engine,
    workspace: &Workspace,
    task: &Value,
    wait: bool,
) -> Result<(Arc<AppServer>, Value, Value), String> {
    registered_project(workspace, task)?;
    let link = executor_link(engine, task, true)?;
    let id = link["threadId"]
        .as_str()
        .ok_or("协作原生会话回执尚不完整")?;
    let expected = task["currentTurnId"]
        .as_str()
        .filter(|id| process::valid_turn_id(id))
        .ok_or("协作原生回合回执尚不完整")?;
    let server = engine.server()?;
    let context = polled_context(engine, &server, id, &link, expected, wait)?;
    bound_policy(task, file_declarations(task)?)?.check_context(&context)?;
    verify_directory(&link)?;
    let turn = latest_turn(&server, id)?;
    if turn["id"] != expected {
        return Err("协作执行回合已变化".into());
    }
    Ok((server, link, turn))
}

pub(crate) fn read(
    engine: &Engine,
    workspace: &Workspace,
    task: &Value,
    wait: bool,
) -> Result<Value, String> {
    verified_execution(engine, workspace, task, wait).map(|(_, _, turn)| turn)
}

pub(crate) fn send(
    engine: &Engine,
    workspace: &Workspace,
    task: &Value,
    text: &str,
) -> Result<Sent, String> {
    let (server, link, previous_turn) = verified_execution(engine, workspace, task, false)?;
    let id = link["threadId"]
        .as_str()
        .ok_or("协作原生会话回执尚不完整")?;
    let expected = turn_id(&previous_turn)?;
    let policy = bound_policy(task, contract_files(task)?)?;
    if previous_turn["status"] == "inProgress" {
        no_external_tools(&server, id)?;
        verify_directory(&link)?;
        let response = server.request(
            "turn/steer",
            json!({"threadId":id,"expectedTurnId":expected,"input":native_input(text)}),
        )?;
        if response["turnId"] != expected {
            return Err("协作补充回执回合不匹配".into());
        }
        return Ok(Sent {
            turn_id: expected.to_owned(),
            new_turn: false,
            previous_turn,
        });
    }
    if !terminal(&previous_turn) {
        return Err("协作回合状态尚未核实".into());
    }
    let mut params = policy.session_params(engine, &server)?;
    params["threadId"] = id.into();
    params["excludeTurns"] = true.into();
    params["deferGoalContinuation"] = true.into();
    let response = server.request("thread/resume", params)?;
    policy.check_session(&response, id)?;
    no_external_tools(&server, id)?;
    verify_directory(&link)?;
    if contract_files(task)? != policy.files || latest_turn(&server, id)?["id"] != expected {
        return Err("协作文件范围或回合已变化".into());
    }
    let turn_id = begin_turn(&server, &policy, id, text)?;
    Ok(Sent {
        turn_id,
        new_turn: true,
        previous_turn,
    })
}

pub(crate) fn stop(engine: &Engine, _workspace: &Workspace, task: &Value) -> Result<Value, String> {
    let link = executor_link(engine, task, false)?;
    let thread = link["threadId"]
        .as_str()
        .ok_or("协作原生会话回执尚不完整")?;
    let server = engine.server()?;
    let read = server.request(
        "thread/read",
        json!({"threadId":thread,"includeTurns":false}),
    )?;
    if !recovery::matches_thread(&read["thread"], &link) {
        return Err("停止目标的原生执行会话身份不匹配".into());
    }
    let turn = latest_turn(&server, thread)?;
    let id = turn_id(&turn)?;
    if task["currentTurnId"] != id {
        return Err("停止目标回合已变化".into());
    }
    if turn["status"] != "inProgress" {
        return Ok(turn);
    }
    server.request("turn/interrupt", json!({"threadId":thread,"turnId":id}))?;
    let after = latest_turn(&server, thread)?;
    if after["id"] != id {
        return Err("停止回执不属于原协作回合".into());
    }
    Ok(after)
}

pub(crate) fn pending(engine: &Engine, task: &Value) -> Result<Vec<Value>, String> {
    let link = executor_link(engine, task, true)?;
    let thread = link["threadId"]
        .as_str()
        .ok_or("协作原生会话回执尚不完整")?;
    let turn = task["currentTurnId"]
        .as_str()
        .filter(|id| process::valid_turn_id(id))
        .ok_or("协作原生回合回执尚不完整")?;
    let connection = engine
        .connection
        .lock()
        .map_err(|_| "审批连接已失效")?
        .clone();
    match connection {
        Some(server) if server.connected() => server.collaboration_questions(thread, turn),
        _ => Ok(Vec::new()),
    }
}

pub(crate) fn answer(
    engine: &Engine,
    workspace: &Workspace,
    task: &Value,
    origin: &Value,
    answers: Value,
) -> Result<(), String> {
    let (server, link, turn) = verified_execution(engine, workspace, task, false)?;
    let thread = link["threadId"]
        .as_str()
        .ok_or("协作原生会话回执尚不完整")?;
    let id = turn_id(&turn)?;
    if origin["method"] != QUESTION
        || origin["threadId"] != thread
        || origin["turnId"] != id
        || origin["connectionNonce"] != server.connection_nonce()
        || turn["status"] != "inProgress"
    {
        return Err("协作问题不属于当前执行回合或连接".into());
    }
    let request = origin["requestId"].as_str().ok_or("协作原生问题编号无效")?;
    server.respond_scoped_approval(
        &engine.app_data,
        thread,
        request,
        server.connection_nonce(),
        json!({"answers":answers}),
        Some(id),
    )
}

pub(crate) fn answer_resolved(engine: &Engine, origin: &Value) -> bool {
    let (Some(thread), Some(turn), Some(request), Some(nonce)) = (
        origin["threadId"].as_str(),
        origin["turnId"].as_str(),
        origin["requestId"].as_str(),
        origin["connectionNonce"].as_str(),
    ) else {
        return false;
    };
    engine.connection.lock().is_ok_and(|connection| {
        connection.as_ref().is_some_and(|server| {
            server.connection_nonce() == nonce
                && server.collaboration_answer_resolved(thread, turn, request)
        })
    })
}

pub(crate) fn controller_evidence(
    engine: &Engine,
    workspace: &Workspace,
    owner: &str,
) -> Result<Value, String> {
    let link = controller_link(engine, workspace, owner)?;
    let server = engine.server()?;
    read_controller_evidence(engine, &server, owner, &link)
}

pub(crate) fn controller_source_evidence(
    engine: &Engine,
    workspace: &Workspace,
    owner: &str,
    preview_id: &str,
) -> Result<Value, String> {
    let mut link = unique_link(engine, owner)?;
    let frozen = &link["controllerContinuation"];
    if !is_thread_id(owner)
        || !is_thread_id(preview_id)
        || frozen["state"] != "source"
        || frozen["previewId"] != preview_id
        || frozen.get("previousBinding").is_none()
    {
        return Err("原主控没有为本次交接冻结".into());
    }
    registered_project(workspace, &link)?;
    link["controllerContinuation"] = frozen["previousBinding"].clone();
    let server = engine.server()?;
    read_controller_evidence(engine, &server, owner, &link)
}

fn read_controller_evidence(
    engine: &Engine,
    server: &AppServer,
    id: &str,
    link: &Value,
) -> Result<Value, String> {
    let thread = linked_thread(server, id, link, &link["provider"])?;
    let turn = latest_turn(server, id)?;
    if !terminal(&turn)
        || sending::is_active(&thread)
        || server.compacting(id)
        || server.owned_turn(id).is_some()
    {
        return Err("原主控回合尚未结束".into());
    }
    let context =
        read_context(engine, &thread, turn_id(&turn)?)?.ok_or("原主控权限缺少原生记录")?;
    if context["cwd"] != thread["cwd"]
        || context["model"].as_str().is_none_or(str::is_empty)
        || context["effort"].as_str().is_none_or(str::is_empty)
        || context["approval_policy"]
            .as_str()
            .is_none_or(str::is_empty)
        || !controller_provider(&thread["modelProvider"])
    {
        return Err("原主控实际目录、档位或审批未核实".into());
    }
    let sandbox = &context["sandbox_policy"];
    let writable = match sandbox["type"].as_str() {
        Some("readOnly" | "read-only") => false,
        Some("workspaceWrite" | "workspace-write") => {
            parent_write_verified(engine, server, &thread, link, &BTreeSet::new())?;
            true
        }
        _ => return Err("原主控未绑定受支持的项目权限".into()),
    };
    if link["controllerContinuation"].is_object() {
        controller_policy(link)?.check_context(&context)?;
    }
    let restrictions = controller_restrictions(cwd(link)?, &context, writable)?;
    Ok(
        json!({"turn":turn,"cwd":thread["cwd"],"model":context["model"],"effort":context["effort"],
        "provider":thread["modelProvider"],"sandbox":sandbox,"approvalPolicy":context["approval_policy"],
        "writable":writable,"readOnlyPaths":restrictions}),
    )
}

fn controller_restrictions(
    project: &Path,
    context: &Value,
    writable: bool,
) -> Result<BTreeSet<String>, String> {
    let mut restricted = BTreeSet::new();
    for entry in context["permission_profile"]["file_system"]["entries"]
        .as_array()
        .into_iter()
        .flatten()
    {
        if entry["access"] == "deny" {
            return Err("原主控有不能原样继承的读取限制".into());
        }
        if writable && entry["access"] == "read" && entry["path"]["type"] == "path" {
            if let Some(path) = entry["path"]["path"]
                .as_str()
                .filter(|path| Path::new(path).starts_with(project))
            {
                restricted.insert(path.to_owned());
            }
        }
    }
    if writable {
        for name in [
            ".git",
            ".ssh",
            ".aws",
            ".claude",
            ".agents",
            ".codex",
            ".env",
            "credentials",
            "secrets",
        ] {
            restricted.insert(
                project
                    .join(name)
                    .to_str()
                    .ok_or("主控项目路径无效")?
                    .to_owned(),
            );
        }
    }
    Ok(restricted)
}

fn controller_provider(value: &Value) -> bool {
    match value.as_str() {
        Some("openai" | "deepseek") => true,
        #[cfg(test)]
        Some("fixture") => true,
        _ => false,
    }
}

fn controller_policy(link: &Value) -> Result<Policy<'_>, String> {
    let binding = &link["controllerContinuation"];
    let id = binding["previewId"]
        .as_str()
        .filter(|id| is_thread_id(id))
        .ok_or("接续主控登记无效")?;
    let cwd = link["cwd"].as_str().ok_or("接续主控目录未登记")?;
    let writable = binding["writable"].as_bool().ok_or("接续主控权限未登记")?;
    let read_only_paths = binding["readOnlyPaths"]
        .as_array()
        .ok_or("接续主控项目限制未登记")?
        .iter()
        .map(|value| {
            value
                .as_str()
                .map(str::to_owned)
                .ok_or("接续主控项目限制格式无效")
        })
        .collect::<Result<BTreeSet<_>, _>>()?;
    Ok(Policy {
        cwd,
        files: if writable {
            BTreeSet::from([cwd.to_owned()])
        } else {
            BTreeSet::new()
        },
        read_only_paths,
        profile_id: format!("tuyan-controller-{id}"),
        execution: &link["collaborationExecution"],
    })
}

fn update_links(
    engine: &Engine,
    edit: impl FnOnce(&mut Vec<Value>) -> Result<(), String>,
) -> Result<(), String> {
    let mut records = index::records(engine)?;
    let previous = records.clone();
    edit(&mut records)?;
    if previous == records {
        return Ok(());
    }
    write_json(
        &engine
            .app_data
            .join("codex-managed-conversation-links.json"),
        &json!(records),
    )
    .map_err(|e| e.to_string())
}

pub(crate) fn start_controller(
    engine: &Engine,
    workspace: &Workspace,
    owner: &str,
    preview_id: &str,
    expected_evidence: &Value,
    text: &str,
    created: impl FnOnce(&str, &Value) -> Result<(), String>,
) -> Result<String, String> {
    let old = controller_link(engine, workspace, owner)?;
    let server = engine.server()?;
    let evidence = read_controller_evidence(engine, &server, owner, &old)?;
    if &evidence != expected_evidence {
        return Err("主控原生权限或回合已变化，请重新准备交接".into());
    }
    let execution = json!({"model":evidence["model"],"effort":evidence["effort"],"provider":evidence["provider"]});
    let created_at = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .map_err(|error| error.to_string())?;
    let mut link = json!({"cwd":old["cwd"],"provider":execution["provider"],"projectId":old["projectId"],
        "createdAt":created_at,"collaborationExecution":execution,"collaborationDirectory":directory_identity(&old)?,
        "controllerContinuation":{"previewId":preview_id,"state":"candidate","writable":evidence["writable"],
            "sourceThreadId":owner,"readOnlyPaths":evidence["readOnlyPaths"]}});
    let policy = controller_policy(&link)?;
    let mut params = policy.session_params(engine, &server)?;
    params["allowProviderModelFallback"] = false.into();
    params["historyMode"] = "legacy".into();
    params["dynamicTools"] = json!([]);
    params["developerInstructions"] = "同项目接续主控。按工作台已确认的安排接手既有协作关系。由用户在工作台确认发起、移交、送达与成果核验。保留项目受保护的配置和敏感文件。网络和权限提升关闭。".into();
    verify_directory(&link)?;
    let response = server.request("thread/start", params)?;
    let id = response["thread"]["id"]
        .as_str()
        .filter(|id| is_thread_id(id) && *id != owner)
        .ok_or("接续主控原生会话身份无效")?;
    policy.check_session(&response, id)?;
    no_external_tools(&server, id)?;
    if read_controller_evidence(engine, &server, owner, &old)? != evidence {
        return Err("原主控在交接期间出现新回合或权限变化".into());
    }
    link["threadId"] = id.into();
    let mut frozen = old.clone();
    frozen["controllerContinuation"] = json!({"previewId":preview_id,"state":"source",
        "writable":false,"previousBinding":old["controllerContinuation"]});
    update_links(engine, |records| {
        if records.iter().any(|record| record["threadId"] == id) {
            return Err("接续主控原生会话编号已经登记".into());
        }
        let source = records
            .iter_mut()
            .find(|record| **record == old)
            .ok_or("原主控登记已变化")?;
        *source = frozen.clone();
        records.push(link.clone());
        Ok(())
    })?;
    let preflight = created(id, &link).and_then(|_| verify_directory(&link));
    if let Err(error) = preflight {
        // Both links can still be recovered safely. No native turn was attempted.
        update_links(engine, |records| {
            let source = records
                .iter_mut()
                .find(|record| **record == frozen)
                .ok_or("原主控冻结记录已变化")?;
            *source = old;
            let candidate = records
                .iter_mut()
                .find(|record| **record == link)
                .ok_or("接续主控试运行登记已变化")?;
            candidate["controllerContinuation"]["state"] = "failed".into();
            Ok(())
        })
        .map_err(|rollback| format!("{error}。原主控恢复待核实：{rollback}"))?;
        return Err(error);
    }
    let candidate = controller_policy(&link)?;
    begin_turn(&server, &candidate, id, text)
}

pub(crate) fn verify_controller_candidate(
    engine: &Engine,
    workspace: &Workspace,
    candidate: &str,
    turn: &str,
) -> Result<Value, String> {
    let link = unique_link(engine, candidate)?;
    if link["controllerContinuation"]["state"] != "candidate" {
        return Err("接续主控还未进入候选状态".into());
    }
    registered_project(workspace, &link)?;
    verify_directory(&link)?;
    let server = engine.server()?;
    let context = polled_context(engine, &server, candidate, &link, turn, true)?;
    controller_policy(&link)?.check_context(&context)?;
    no_external_tools(&server, candidate)?;
    let observed = latest_turn(&server, candidate)?;
    if observed["id"] != turn {
        return Err("接续主控原生回合身份未核实".into());
    }
    Ok(observed)
}

pub(crate) fn finish_controller(
    engine: &Engine,
    owner: &str,
    candidate: &str,
    preview_id: &str,
) -> Result<(), String> {
    if owner == candidate {
        return Err("接续主控原生会话身份无效".into());
    }
    update_links(engine, |records| {
        let source = records
            .iter()
            .position(|record| {
                record["threadId"] == owner
                    && record["controllerContinuation"]["previewId"] == preview_id
            })
            .ok_or("原主控交接未冻结")?;
        let target = records
            .iter()
            .position(|record| {
                record["threadId"] == candidate
                    && record["controllerContinuation"]["previewId"] == preview_id
                    && record["controllerContinuation"]["sourceThreadId"] == owner
            })
            .ok_or("候选主控登记无效")?;
        if records[source]["cwd"] != records[target]["cwd"]
            || records[source]["projectId"] != records[target]["projectId"]
        {
            return Err("主控交接的项目范围已变化".into());
        }
        if records[source]["controllerContinuation"]["state"] == "retired"
            && records[source]["controllerContinuation"]["successorThreadId"] == candidate
            && records[target]["controllerContinuation"]["state"] == "active"
        {
            return Ok(());
        }
        if records[source]["controllerContinuation"]["state"] != "source"
            || records[target]["controllerContinuation"]["state"] != "candidate"
        {
            return Err("交接双方的冻结状态已变化".into());
        }
        records[source]["controllerContinuation"]["state"] = "retired".into();
        records[source]["controllerContinuation"]["successorThreadId"] = candidate.into();
        if let Some(binding) = records[source]["controllerContinuation"].as_object_mut() {
            binding.remove("previousBinding");
        }
        records[target]["controllerContinuation"]["state"] = "active".into();
        Ok(())
    })
}

pub(crate) fn prepare_controller_followup(
    engine: &Engine,
    workspace: &Workspace,
    server: &AppServer,
    id: &str,
    link: &Value,
) -> Result<Value, String> {
    registered_project(workspace, link)?;
    verify_directory(link)?;
    let evidence = read_controller_evidence(engine, server, id, link)?;
    let policy = controller_policy(link)?;
    let mut resume = policy.session_params(engine, server)?;
    resume["threadId"] = id.into();
    resume["excludeTurns"] = true.into();
    resume["deferGoalContinuation"] = true.into();
    let response = server.request("thread/resume", resume)?;
    policy.check_session(&response, id)?;
    no_external_tools(server, id)?;
    verify_directory(link)?;
    if read_controller_evidence(engine, server, id, link)? != evidence {
        return Err("接续主控原生身份或回合已变化".into());
    }
    Ok(policy.turn_params(id, ""))
}

pub(crate) fn verify_controller_steer(
    engine: &Engine,
    workspace: &Workspace,
    server: &AppServer,
    id: &str,
    link: &Value,
    turn: &str,
) -> Result<(), String> {
    registered_project(workspace, link)?;
    verify_directory(link)?;
    let context = polled_context(engine, server, id, link, turn, false)?;
    controller_policy(link)?.check_context(&context)?;
    no_external_tools(server, id)
}

#[cfg(test)]
mod tests {
    use super::*;

    const TASK: &str = "11111111-1111-1111-1111-111111111111";
    const THREAD: &str = "22222222-2222-2222-2222-222222222222";

    #[test]
    fn collaborative_write_scope_rejects_outside_protected_and_aliased_paths() {
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let cwd = root.join("work");
        fs::create_dir(&cwd).unwrap();
        let existing = cwd.join("draft.md");
        fs::write(&existing, "fixture").unwrap();
        let checked =
            |files| contract_files(&json!({"cwd":cwd,"contract":{"writableFiles":files}}));
        assert_eq!(
            checked(json!([existing, cwd.join("new.md")]))
                .unwrap()
                .len(),
            2
        );
        for invalid in [
            root.join("outside.md"),
            cwd.clone(),
            cwd.join(".git/config"),
            cwd.join(".env.local"),
            cwd.join("private.key"),
            cwd.join("credentials.json"),
            cwd.join("sub/../draft.md"),
            cwd.join("*.md"),
        ] {
            assert!(checked(json!([invalid])).is_err(), "{invalid:?}");
        }
        assert!(checked(json!([existing, existing])).is_err());
        let alias = cwd.join("alias.md");
        fs::hard_link(&existing, &alias).unwrap();
        assert!(checked(json!([existing])).is_err());
        assert!(checked(json!([alias])).is_err());
        #[cfg(unix)]
        {
            let shortcut = cwd.join("shortcut.md");
            std::os::unix::fs::symlink(root.join("outside.md"), &shortcut).unwrap();
            assert!(checked(json!([shortcut])).is_err());
        }
    }

    #[test]
    fn native_session_cannot_widen_contract_or_change_execution_identity() {
        let file = "/fixture/project/draft.md";
        let task = json!({"taskId":TASK,"cwd":"/fixture/project",
            "execution":{"provider":"openai","model":"gpt-6.2-sol","effort":"medium"}});
        let policy = bound_policy(&task, BTreeSet::from([file.to_owned()])).unwrap();
        let fixture = json!({
            "thread":{"id":THREAD,"cwd":policy.cwd,"modelProvider":"openai","environments":policy.environment()},
            "model":"gpt-6.2-sol","reasoningEffort":"medium","approvalPolicy":"never","approvalsReviewer":"user",
            "sandbox":{"type":"workspaceWrite","writableRoots":[file],"networkAccess":false,
                "excludeTmpdirEnvVar":true,"excludeSlashTmp":true},
            "activePermissionProfile":{"id":policy.profile_id,"extends":":read-only"}
        });
        assert!(policy.check_session(&fixture, THREAD).is_ok());
        assert!(policy.check_session(&fixture, TASK).is_err());
        for (path, value) in [
            ("/sandbox/networkAccess", json!(true)),
            (
                "/sandbox/writableRoots",
                json!([file, "/fixture/project/other.md"]),
            ),
            ("/sandbox/excludeSlashTmp", json!(false)),
            ("/activePermissionProfile/extends", json!(":workspace")),
            ("/thread/modelProvider", json!("other")),
            (
                "/thread/environments/0/runtimeWorkspaceRoots",
                json!(["/fixture"]),
            ),
            ("/approvalPolicy", json!("on-request")),
        ] {
            let mut changed = fixture.clone();
            *changed.pointer_mut(path).unwrap() = value;
            assert!(policy.check_session(&changed, THREAD).is_err(), "{path}");
        }
        let context = json!({"cwd":policy.cwd,"model":"gpt-6.2-sol","effort":"medium","approval_policy":"never",
            "sandbox_policy":{"type":"workspace-write","writable_roots":[file],"network_access":false,
                "exclude_tmpdir_env_var":true,"exclude_slash_tmp":true}});
        assert!(policy.check_context(&context).is_ok());
        let mut changed = context.clone();
        changed["sandbox_policy"]["networkAccess"] = true.into();
        assert!(policy.check_context(&changed).is_err());
        let mut changed = context.clone();
        changed["sandbox_policy"]["writable_roots"] = json!(["/fixture/project"]);
        assert!(policy.check_context(&changed).is_err());
        assert!(bound_policy(&task, BTreeSet::new())
            .unwrap()
            .check_context(&context)
            .is_err());
    }
}
