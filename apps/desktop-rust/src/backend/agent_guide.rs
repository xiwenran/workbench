use super::{error, products, research_radar, state_json, Backend, Body};
use crate::local_cli;
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Method, Response, StatusCode, Uri};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const ENV_PROBE_TTL: Duration = Duration::from_secs(300);

#[derive(Clone)]
struct CachedEnvProbe {
    probed_at: Instant,
    bundled_node: Option<PathBuf>,
    python_bin: Option<PathBuf>,
    yizhuan_bin: Option<PathBuf>,
    skill_docs: HashMap<&'static str, (PathBuf, bool, String)>,
}

#[derive(Default)]
pub(super) struct State {
    env_cache: Mutex<Option<CachedEnvProbe>>,
}

pub(super) fn spawn_startup_warmup(backend: Arc<Backend>) {
    std::thread::spawn(move || {
        if backend.closing.load(std::sync::atomic::Ordering::Acquire) {
            return;
        }
        let _ = build_snapshot(&backend, false);
    });
}

pub(super) enum Action {
    Snapshot { refresh: bool },
    Reveal,
    SyncLocal,
}

pub(super) fn route(method: &Method, uri: &Uri) -> Option<Action> {
    match (method, uri.path()) {
        (&Method::GET, "/api/agent-guide/snapshot") => {
            let refresh = uri
                .query()
                .is_some_and(|q| q.split('&').any(|pair| pair == "refresh=1" || pair == "refresh=true"));
            Some(Action::Snapshot { refresh })
        }
        (&Method::POST, "/api/agent-guide/reveal") => Some(Action::Reveal),
        (&Method::POST, "/api/agent-guide/sync-local") => Some(Action::SyncLocal),
        _ => None,
    }
}

pub(super) async fn handle(
    backend: Arc<Backend>,
    action: Action,
    body: Incoming,
) -> Response<Body> {
    match action {
        Action::Snapshot { refresh } => {
            state_json(backend, move |backend| Ok(build_snapshot(backend, refresh))).await
        }
        Action::SyncLocal => {
            state_json(backend, |backend| sync_skills_to_local_tools(backend).map_err(Into::into)).await
        }
        Action::Reveal => {
            let bytes = match Limited::new(body, 8 * 1024).collect().await {
                Ok(collected) => collected.to_bytes(),
                Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "请求参数过大"),
            };
            let input: Value = match serde_json::from_slice(&bytes) {
                Ok(v) => v,
                Err(_) => return error(StatusCode::BAD_REQUEST, "请求参数格式无效"),
            };
            let target_kind = input["kind"].as_str().unwrap_or("");
            let skill_id = input["skillId"].as_str().unwrap_or("").to_string();
            let kind = target_kind.to_string();
            state_json(backend, move |backend| {
                reveal_allowed_target(backend, &kind, &skill_id).map_err(Into::into)
            })
            .await
        }
    }
}

struct SkillSpec {
    id: &'static str,
    name: &'static str,
    category: &'static str,
    summary: &'static str,
    rel_dir: &'static str,
    platform_support: &'static str,
    requires_python_deps: bool,
    requires_bridge: bool,
    requires_optional_adapter: bool,
    requires_baidu: bool,
}

const SKILLS: &[SkillSpec] = &[
    SkillSpec {
        id: "xiaohongshu-product-upload",
        name: "千帆商品上传",
        category: "商品与网盘",
        summary: "创建商品草稿、分项改价换图、维护规格与多店批量上传，自动复用已登记的网盘发货信息。",
        rel_dir: "product-workspace/skills/xiaohongshu-product-upload",
        platform_support: "支持 macOS / Windows（需开启比特浏览器与 Python 环境）",
        requires_python_deps: true,
        requires_bridge: false,
        requires_optional_adapter: false,
        requires_baidu: false,
    },
    SkillSpec {
        id: "xiaohongshu-shop-ops",
        name: "千帆店铺数据",
        category: "商品与网盘",
        summary: "导出千帆订单明细、拉取店铺核心经营指标，并同步维护商品分类分组。",
        rel_dir: "product-workspace/skills/xiaohongshu-shop-ops",
        platform_support: "支持 macOS / Windows（需开启比特浏览器与 Python 环境）",
        requires_python_deps: true,
        requires_bridge: false,
        requires_optional_adapter: false,
        requires_baidu: false,
    },
    SkillSpec {
        id: "baidu-netdisk",
        name: "百度网盘",
        category: "商品与网盘",
        summary: "复用工作台网盘授权，支持目录浏览、关键词检索、创建分享链接与文件上传。",
        rel_dir: "product-workspace/skills/baidu-netdisk",
        platform_support: "支持 macOS / Windows（随工作台内置，无需额外安装）",
        requires_python_deps: false,
        requires_bridge: false,
        requires_optional_adapter: false,
        requires_baidu: true,
    },
    SkillSpec {
        id: "workbench-notes",
        name: "笔记制作",
        category: "笔记制作",
        summary: "调用工作台内置图文合成能力，支持课件导图、实拍合成、拼图、封面与翻页视频。",
        rel_dir: "agent-skills/workbench-notes",
        platform_support: "支持 macOS / Windows（随工作台内置，使用时保持工作台处于打开状态）",
        requires_python_deps: false,
        requires_bridge: true,
        requires_optional_adapter: false,
        requires_baidu: false,
    },
    SkillSpec {
        id: "workbench-publish",
        name: "发布管理",
        category: "发布管理",
        summary: "查询发布账号、上传图文或视频素材、核对排期并写入排期表，不自动触发直接发布。",
        rel_dir: "agent-skills/workbench-publish",
        platform_support: "支持 macOS / Windows（需保持工作台打开并完成账号授权）",
        requires_python_deps: false,
        requires_bridge: true,
        requires_optional_adapter: false,
        requires_baidu: false,
    },
    SkillSpec {
        id: "topic-radar",
        name: "选题参考",
        category: "运营数据",
        summary: "支持本地标准快照导入、主题分组过滤与快速检索，可选接入采集适配器获取新数据。",
        rel_dir: "agent-skills/topic-radar",
        platform_support: "支持 macOS / Windows / Linux（本地导入与查阅零依赖）",
        requires_python_deps: false,
        requires_bridge: false,
        requires_optional_adapter: true,
        requires_baidu: false,
    },
];

fn current_platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

fn find_in_path(home: &Path, binary: &str) -> Option<PathBuf> {
    let mut dirs = vec![
        home.join(".local/bin"),
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/Library/Frameworks/Python.framework/Versions/3.13/bin"),
        PathBuf::from("/usr/local/bin"),
        PathBuf::from("/usr/bin"),
        PathBuf::from("/bin"),
    ];
    if let Ok(path_var) = std::env::var("PATH") {
        for seg in std::env::split_paths(&path_var) {
            if seg.is_absolute() && !dirs.iter().any(|d| d == &seg) {
                dirs.push(seg);
            }
        }
    }
    #[cfg(windows)]
    let names = [format!("{binary}.exe"), format!("{binary}.cmd"), binary.to_owned()];
    #[cfg(not(windows))]
    let names = [binary.to_owned()];

    for dir in dirs {
        for name in &names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn resolve_executable_and_bundle() -> (PathBuf, Option<PathBuf>) {
    let exe = std::env::current_exe().unwrap_or_else(|_| {
        if cfg!(target_os = "macos") {
            PathBuf::from("/Applications/工作台.app/Contents/MacOS/workbench-desktop")
        } else {
            PathBuf::from("workbench-desktop.exe")
        }
    });
    let bundle = exe
        .parent()
        .filter(|p| p.file_name().is_some_and(|n| n == "MacOS"))
        .and_then(|p| p.parent())
        .filter(|p| p.file_name().is_some_and(|n| n == "Contents"))
        .and_then(|p| p.parent())
        .map(Path::to_path_buf);
    (exe, bundle)
}

/// 优先解析已激活增量 overlay 中的 agent-skills 目录，再回退宿主 resources 与开发仓库。
fn resolve_skill_dir(app_data: &Path, resources: &Path, spec: &SkillSpec) -> PathBuf {
    let overlay_dir = app_data.join("updates/active").join(spec.rel_dir);
    if overlay_dir.join("SKILL.md").is_file() {
        return overlay_dir;
    }
    let direct = resources.join(spec.rel_dir);
    if direct.is_dir() {
        return direct;
    }
    if let Some(repo_res) = resources
        .parent()
        .and_then(Path::parent)
        .map(|p| p.join("resources").join(spec.rel_dir))
    {
        if repo_res.is_dir() {
            return repo_res;
        }
    }
    direct
}

fn resolve_bundled_node(resources: &Path) -> Option<PathBuf> {
    let candidates = if cfg!(windows) {
        [
            resources.join("bundled-node/bin/node.exe"),
            resources.join("bundled-node/node.exe"),
        ]
    } else {
        [
            resources.join("bundled-node/bin/node"),
            resources.join("bundled-node/node"),
        ]
    };
    candidates.into_iter().find(|p| p.is_file())
}

fn bridge_channel_ready(app_data: &Path) -> (bool, Option<String>) {
    let bridge_dir = app_data.join("bridge");
    for channel in ["production", "candidate", "development"] {
        let handshake = bridge_dir.join(format!("{channel}.json"));
        if handshake.is_file() {
            return (true, Some(handshake.display().to_string()));
        }
    }
    (false, None)
}

/// 复用商品网盘设置的唯一真源（只读判断凭据是否就绪，不暴露凭据内容）。
fn baidu_netdisk_configured(app_data: &Path) -> bool {
    products::settings::netdisk_profile(app_data)
        .ok()
        .is_some_and(|profile| profile.token().is_ok())
}

fn build_verify_command(
    spec: &SkillSpec,
    skill_dir: &Path,
    exe: &Path,
    app_data: &Path,
    node_cmd: &str,
    radar_dir: &Path,
) -> String {
    let py = if cfg!(windows) { "python" } else { "python3" };
    match spec.id {
        "xiaohongshu-product-upload" => format!(
            "{py} \"{}/scripts/upload.py\" doctor",
            skill_dir.display()
        ),
        "xiaohongshu-shop-ops" => format!(
            "{py} \"{}/scripts/shop_ops.py\" --help",
            skill_dir.display()
        ),
        "baidu-netdisk" => {
            if cfg!(windows) {
                format!(
                    "'{{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}}' | & \"{}\" --mcp-baidu-netdisk \"{}\"",
                    exe.display(),
                    app_data.display()
                )
            } else {
                format!(
                    "printf '%s\\n' '{{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}}' | \"{}\" --mcp-baidu-netdisk \"{}\"",
                    exe.display(),
                    app_data.display()
                )
            }
        }
        "workbench-notes" => format!(
            "\"{node_cmd}\" \"{}/scripts/workbench-notes.mjs\" context",
            skill_dir.display()
        ),
        "workbench-publish" => format!(
            "\"{node_cmd}\" \"{}/scripts/workbench-publish.mjs\" accounts",
            skill_dir.display()
        ),
        "topic-radar" => format!(
            "{py} \"{}/scripts/yizhuan_radar_sync.py\" doctor --data-dir \"{}\"",
            skill_dir.display(),
            radar_dir.display()
        ),
        _ => String::new(),
    }
}

fn build_mcp_toml_str(exe: &Path, app_data: &Path) -> String {
    let mut root = toml::Table::new();
    let mut servers = toml::Table::new();
    let mut entry = toml::Table::new();
    entry.insert("enabled".into(), toml::Value::Boolean(true));
    entry.insert(
        "command".into(),
        toml::Value::String(exe.display().to_string()),
    );
    entry.insert(
        "args".into(),
        toml::Value::Array(vec![
            toml::Value::String("--mcp-baidu-netdisk".into()),
            toml::Value::String(app_data.display().to_string()),
        ]),
    );
    entry.insert("startup_timeout_sec".into(), toml::Value::Integer(30));
    entry.insert("tool_timeout_sec".into(), toml::Value::Integer(60));
    servers.insert("workbench_baidu_netdisk".into(), toml::Value::Table(entry));
    root.insert("mcp_servers".into(), toml::Value::Table(servers));
    toml::to_string_pretty(&root)
        .unwrap_or_default()
        .trim()
        .to_string()
}

fn build_single_skill_prompt(
    spec: &SkillSpec,
    skill_dir: &Path,
    verify_cmd: &str,
    mcp_json_str: &str,
    mcp_toml_str: &str,
    cli_home: &Path,
) -> String {
    let codex_skills = cli_home.join(".codex").join("skills");
    let shared_skills = cli_home.join(".agents").join("skills");
    let mut out = format!(
        "请将「{}」（{}）接入当前 AI 工具的技能目录：\n\
1. 先读取说明文档：`{}/SKILL.md`。\n\
2. 将目录 `{}` 链接或复制到当前工具的技能目录（如 Codex 桌面端 / CLI 为 `{}` 或 `{}`，名称保持 `{}`），不改写原目录。\n",
        spec.name,
        spec.id,
        skill_dir.display(),
        skill_dir.display(),
        codex_skills.display(),
        shared_skills.display(),
        spec.id,
    );
    if spec.requires_baidu {
        let codex_cfg = cli_home.join(".codex").join("config.toml");
        out.push_str(&format!(
            "3. 在外部服务配置中添加百度网盘 MCP 服务（Codex 桌面端 / CLI 请合并至 `{}`，其他 JSON 配置工具使用下方 JSON）：\n\
```toml\n{mcp_toml_str}\n```\n\
```json\n{mcp_json_str}\n```\n",
            codex_cfg.display()
        ));
        out.push_str(&format!(
            "4. 运行只读校验命令确认连通（不修改线上数据）：\n```bash\n{verify_cmd}\n```\n"
        ));
    } else if spec.requires_python_deps {
        out.push_str(&format!(
            "3. 若本机 Python 缺少依赖，先在独立虚拟环境安装 `{}/requirements.txt`。\n\
4. 运行只读校验命令确认就绪：\n```bash\n{verify_cmd}\n```\n",
            skill_dir.display()
        ));
    } else {
        out.push_str(&format!(
            "3. 运行只读校验命令确认就绪（不修改业务数据）：\n```bash\n{verify_cmd}\n```\n"
        ));
    }
    out.push_str("完成后汇报检查结果，如有缺项则列出下一步操作。");
    out
}

fn build_master_prompt(
    app_display: &str,
    node_cmd: &str,
    app_data: &Path,
    radar_dir: &Path,
    cli_home: &Path,
    mcp_json_str: &str,
    mcp_toml_str: &str,
    skill_entries: &[(String, String, PathBuf, String)],
) -> String {
    let codex_skills = cli_home.join(".codex").join("skills");
    let shared_skills = cli_home.join(".agents").join("skills");
    let agy_skills = cli_home.join(".gemini").join("config").join("skills");
    let codex_cfg = cli_home.join(".codex").join("config.toml");
    let mut lines = vec![
        "请将本机已安装的「业务工作台」全部 6 项内置能力与百度网盘 MCP 服务接入当前 AI 工具环境（写入技能目录或配置文件前先确认目标路径，仅合并新增条目，不覆盖已有配置）：".to_string(),
        String::new(),
        "## 一、本机工作台与目标技能目录".to_string(),
        format!("- 工作台应用：`{app_display}`"),
        format!("- 应用数据目录：`{}`", app_data.display()),
        format!("- 随包 Node.js 运行程序：`{node_cmd}`（笔记制作与发布管理脚本直接使用此程序）"),
        format!("- 选题参考数据目录：`{}`", radar_dir.display()),
        format!("- Codex 桌面端 / CLI 技能目录：`{}`（通用共享目录：`{}`）", codex_skills.display(), shared_skills.display()),
        format!("- Antigravity CLI 技能目录：`{}`", agy_skills.display()),
        String::new(),
        "## 二、需接入的 6 项能力（逐项链接或复制到当前工具对应的技能目录并阅读 SKILL.md）".to_string(),
    ];
    for (idx, (id, name, dir, verify)) in skill_entries.iter().enumerate() {
        lines.push(format!(
            "{}. **{}** (`{}`)\n   - 目录：`{}`\n   - 只读校验：`{}`",
            idx + 1,
            name,
            id,
            dir.display(),
            verify
        ));
    }
    lines.push(String::new());
    lines.push("## 三、添加百度网盘 MCP 服务配置".to_string());
    lines.push(format!(
        "1. Codex 桌面端 / Codex CLI（无损合并到 `{}`）：",
        codex_cfg.display()
    ));
    lines.push(format!("```toml\n{mcp_toml_str}\n```"));
    lines.push("2. 采用 JSON 配置文件的外部 AI 工具：".to_string());
    lines.push(format!("```json\n{mcp_json_str}\n```"));
    lines.push(String::new());
    lines.push("## 四、按需准备的本机环境".to_string());
    lines.push("- 使用笔记制作与发布管理时，保持工作台处于打开状态即可通过 127.0.0.1 本地回环桥直接调用。".to_string());
    lines.push("- 使用千帆商品上传或千帆店铺数据时，需在独立虚拟环境中安装各自目录下的 `requirements.txt` 并开启比特浏览器。".to_string());
    lines.push("- 使用选题参考本地导入与检索无需额外依赖；如需自动采集新数据，可按需安装并登录可选采集适配器。".to_string());
    lines.push(String::new());
    lines.push("## 五、完成验收".to_string());
    lines.push("接入完成后，逐项运行上方只读校验命令（不修改线上数据），以表格汇报各项就绪状态与待补齐项。".to_string());
    lines.join("\n")
}

fn load_env_probe(backend: &Backend, cli_home: &Path, refresh: bool) -> CachedEnvProbe {
    if !refresh {
        if let Ok(guard) = backend.agent_guide.env_cache.lock() {
            if let Some(cached) = guard.as_ref() {
                if cached.probed_at.elapsed() < ENV_PROBE_TTL {
                    return cached.clone();
                }
            }
        }
    }
    let resources = &backend.engine.resources_dir;
    let app_data = &backend.engine.app_data;
    let bundled_node = resolve_bundled_node(resources);
    let python_bin = find_in_path(cli_home, "python3").or_else(|| find_in_path(cli_home, "python"));
    let yizhuan_bin = find_in_path(cli_home, "yizhuan");
    let mut skill_docs = HashMap::with_capacity(SKILLS.len());
    for spec in SKILLS {
        let dir = resolve_skill_dir(app_data, resources, spec);
        let skill_file = dir.join("SKILL.md");
        let exists = skill_file.is_file();
        let markdown = if exists {
            fs::read_to_string(&skill_file).unwrap_or_default()
        } else {
            String::new()
        };
        skill_docs.insert(spec.id, (dir, exists, markdown));
    }
    let fresh = CachedEnvProbe {
        probed_at: Instant::now(),
        bundled_node,
        python_bin,
        yizhuan_bin,
        skill_docs,
    };
    if let Ok(mut guard) = backend.agent_guide.env_cache.lock() {
        *guard = Some(fresh.clone());
    }
    fresh
}

fn build_snapshot(backend: &Backend, refresh: bool) -> Value {
    let resources = &backend.engine.resources_dir;
    let home = &backend.engine.home;
    let app_data = &backend.engine.app_data;
    let cli_home = local_cli::user_home_for_cli(home);
    let cli_snapshot = backend.engine.local_cli.snapshot(app_data, &cli_home, refresh);
    let cli_ready_count = cli_snapshot["clients"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter(|c| c["status"].as_str() == Some("ready"))
                .count()
        })
        .unwrap_or(0);

    let (exe, bundle) = resolve_executable_and_bundle();
    let app_display = bundle
        .as_ref()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| exe.display().to_string());
    let env_probe = load_env_probe(backend, &cli_home, refresh);
    let bundled_node = env_probe.bundled_node;
    let node_cmd = bundled_node
        .as_ref()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| "node".to_string());
    let python_bin = env_probe.python_bin;
    let yizhuan_bin = env_probe.yizhuan_bin;
    let (bridge_ok, _bridge_path) = bridge_channel_ready(app_data);
    let baidu_ok = baidu_netdisk_configured(app_data);
    let radar_dir = research_radar::resolve_radar_dir(&backend.workspace, home);

    let mcp_config = json!({
        "mcpServers": {
            "workbench_baidu_netdisk": {
                "command": exe.display().to_string(),
                "args": ["--mcp-baidu-netdisk", app_data.display().to_string()]
            }
        }
    });
    let mcp_json_str = serde_json::to_string_pretty(&mcp_config).unwrap_or_else(|_| "{}".into());
    let mcp_toml_str = build_mcp_toml_str(&exe, app_data);

    let mut skills_json = Vec::new();
    let mut prompt_entries = Vec::new();
    let mut ready_count = 0usize;

    for spec in SKILLS {
        let (dir, file_exists, markdown) = env_probe
            .skill_docs
            .get(spec.id)
            .cloned()
            .unwrap_or_else(|| {
                let d = resolve_skill_dir(app_data, resources, spec);
                let f = d.join("SKILL.md");
                let ex = f.is_file();
                let md = if ex { fs::read_to_string(&f).unwrap_or_default() } else { String::new() };
                (d, ex, md)
            });
        let skill_file = dir.join("SKILL.md");
        let verify_cmd = build_verify_command(spec, &dir, &exe, app_data, &node_cmd, &radar_dir);

        let mut missing = Vec::new();
        if !file_exists {
            missing.push("未找到内置说明文档，请确认已安装完整版本的工作台".to_string());
        }
        if spec.requires_bridge && !bridge_ok {
            missing.push("本地回环桥未启动，请保持工作台处于打开状态".to_string());
        }
        if spec.requires_python_deps && python_bin.is_none() {
            missing.push("未检测到本机 Python 3 环境，请先安装后再使用".to_string());
        }
        if spec.requires_baidu && !baidu_ok {
            missing.push("尚未完成百度网盘授权，请先前往「设置 → 外部连接 → 百度网盘」完成连接".to_string());
        }
        // 可选采集适配器不阻断 topic-radar 本地查阅与导入的就绪状态
        let _optional = spec.requires_optional_adapter;

        let ready = missing.is_empty();
        if ready {
            ready_count += 1;
        }
        let ready_label = if ready { "已就绪" } else { "待配置" };

        let single_prompt = build_single_skill_prompt(
            spec,
            &dir,
            &verify_cmd,
            &mcp_json_str,
            &mcp_toml_str,
            &cli_home,
        );
        prompt_entries.push((
            spec.id.to_string(),
            spec.name.to_string(),
            dir.clone(),
            verify_cmd.clone(),
        ));

        skills_json.push(json!({
            "id": spec.id,
            "name": spec.name,
            "category": spec.category,
            "summary": spec.summary,
            "platformSupport": spec.platform_support,
            "ready": ready,
            "readyLabel": ready_label,
            "missingHints": missing,
            "skillDir": dir.display().to_string(),
            "skillFile": skill_file.display().to_string(),
            "verifyCommand": verify_cmd,
            "agentPrompt": single_prompt,
            "markdown": markdown,
        }));
    }

    let master_prompt = build_master_prompt(
        &app_display,
        &node_cmd,
        app_data,
        &radar_dir,
        &cli_home,
        &mcp_json_str,
        &mcp_toml_str,
        &prompt_entries,
    );

    let doctor = json!([
        {
            "id": "local-cli",
            "label": "本机官方 AI CLI",
            "ok": cli_ready_count > 0,
            "detail": if cli_ready_count > 0 {
                format!("已检测到 {cli_ready_count} 个已登录的官方 CLI（Codex / Antigravity / Grok）")
            } else {
                "未检测到已登录的官方 CLI，请在「AI 引擎」分区完成安装与登录".to_string()
            }
        },
        {
            "id": "workbench-bridge",
            "label": "本地回环通信桥",
            "ok": bridge_ok,
            "detail": if bridge_ok {
                "127.0.0.1 本地回环桥正在运行，支持 macOS 与 Windows 跨平台调用"
            } else {
                "请保持工作台处于打开状态以启用本地回环桥"
            }
        },
        {
            "id": "bundled-node",
            "label": "随包 Node.js 环境",
            "ok": bundled_node.is_some(),
            "detail": if bundled_node.is_some() {
                "已随应用内置 bundled-node，无需额外安装"
            } else {
                "未检测到随包 Node.js，当前回退使用系统 node"
            }
        },
        {
            "id": "python3",
            "label": "Python 3 环境",
            "ok": python_bin.is_some(),
            "detail": if python_bin.is_some() {
                "已检测到本机 Python 3"
            } else {
                "未检测到 Python 3（仅千帆商品与店铺数据需要）"
            }
        },
        {
            "id": "baidu-netdisk",
            "label": "百度网盘授权",
            "ok": baidu_ok,
            "detail": if baidu_ok {
                "已完成授权，可直接启用百度网盘 MCP 服务"
            } else {
                "请先前往「设置 → 外部连接 → 百度网盘」完成连接"
            }
        },
        {
            "id": "topic-radar-adapter",
            "label": "选题采集工具（可选）",
            "ok": yizhuan_bin.is_some(),
            "optional": true,
            "detail": if yizhuan_bin.is_some() {
                "已检测到可选采集工具，支持自动抓取最新选题数据"
            } else {
                "未安装可选采集工具（不影响本地 JSON / CSV 导入与看板浏览）"
            }
        }
    ]);

    json!({
        "platform": current_platform(),
        "platformNote": "支持 macOS 与 Windows 本地 127.0.0.1 回环调用，外部 AI 工具直接复用工作台本机授权",
        "readyCount": ready_count,
        "totalCount": SKILLS.len(),
        "localCli": cli_snapshot,
        "paths": {
            "appBundle": app_display,
            "executable": exe.display().to_string(),
            "resources": resources.display().to_string(),
            "appData": app_data.display().to_string(),
            "bundledNode": node_cmd,
            "radarDataDir": radar_dir.display().to_string()
        },
        "mcpConfig": mcp_config,
        "mcpConfigJson": mcp_json_str,
        "mcpConfigToml": mcp_toml_str,
        "doctor": doctor,
        "skills": skills_json,
        "masterPrompt": master_prompt
    })
}

fn sync_skills_to_local_tools(backend: &Backend) -> Result<Value, String> {
    let app_data = &backend.engine.app_data;
    let resources = &backend.engine.resources_dir;
    let cli_home = local_cli::user_home_for_cli(&backend.engine.home);
    if !cli_home.is_absolute() || !cli_home.is_dir() {
        return Err("未定位到本机用户主目录，请改用「复制接入指引」手动接入".into());
    }

    let mut target_roots = vec![
        cli_home.join(".codex").join("skills"),
        cli_home.join(".agents").join("skills"),
        cli_home.join(".grok").join("skills"),
    ];
    if cli_home.join(".gemini").is_dir()
        || local_cli::find_cli_executable(local_cli::CliId::Agy, &cli_home).is_some()
    {
        target_roots.push(cli_home.join(".gemini").join("config").join("skills"));
    }

    let mut synced_skills = 0usize;
    for spec in SKILLS {
        let src = resolve_skill_dir(app_data, resources, spec);
        if !src.join("SKILL.md").is_file() {
            continue;
        }
        for root in &target_roots {
            let dest = root.join(spec.id);
            if let Ok(meta) = fs::symlink_metadata(&dest) {
                if meta.file_type().is_symlink() {
                    // 保留用户已建立的自定义软链，不强行覆盖
                    continue;
                }
            }
            products::copy_skill_tree(&src, &dest)?;
        }
        synced_skills += 1;
    }

    if synced_skills == 0 {
        return Err("未找到可同步的内置能力说明文件，请检查工作台安装目录".into());
    }

    let codex_home = cli_home.join(".codex");
    let mut mcp_targets: Vec<&'static str> = Vec::new();
    let mut mcp_warnings: Vec<String> = Vec::new();
    if baidu_netdisk_configured(app_data) {
        match products::netdisk_mcp_bridge::sync_codex_config(&codex_home, app_data) {
            Ok(true) => mcp_targets.push("Codex"),
            Ok(false) => {}
            Err(err) => mcp_warnings.push(format!("Codex 网盘 MCP 未写入：{err}")),
        }
        if let Ok(self_exe) = std::env::current_exe() {
            let canonical_app =
                dunce::canonicalize(app_data).unwrap_or_else(|_| app_data.to_path_buf());
            let canonical_exe = dunce::canonicalize(&self_exe).unwrap_or(self_exe);

            if let Some(grok_exe) = local_cli::find_cli_executable(local_cli::CliId::Grok, &cli_home) {
                let mut cmd = Command::new(grok_exe);
                cmd.args([
                    "mcp",
                    "add",
                    "--scope",
                    "user",
                    "workbench_baidu_netdisk",
                    "--",
                ])
                .arg(&canonical_exe)
                .arg("--mcp-baidu-netdisk")
                .arg(&canonical_app)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
                #[cfg(windows)]
                {
                    use std::os::windows::process::CommandExt;
                    cmd.creation_flags(0x0800_0000);
                }
                local_cli::apply_safe_env(&mut cmd, &cli_home);
                if cmd.status().is_ok_and(|s| s.success()) {
                    mcp_targets.push("Grok");
                } else {
                    mcp_warnings.push("Grok 网盘 MCP 自动登记未完成，可复制接入指引手动配置".into());
                }
            }

            if let Some(agy_exe) = local_cli::find_cli_executable(local_cli::CliId::Agy, &cli_home) {
                let mut cmd = Command::new(agy_exe);
                cmd.args(["mcp", "add", "workbench_baidu_netdisk", "--"])
                    .arg(&canonical_exe)
                    .arg("--mcp-baidu-netdisk")
                    .arg(&canonical_app)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null());
                #[cfg(windows)]
                {
                    use std::os::windows::process::CommandExt;
                    cmd.creation_flags(0x0800_0000);
                }
                local_cli::apply_safe_env(&mut cmd, &cli_home);
                if cmd.status().is_ok_and(|s| s.success()) {
                    mcp_targets.push("AGY");
                } else {
                    mcp_warnings.push("AGY 网盘 MCP 自动登记未完成，可复制接入指引手动配置".into());
                }
            }
        }
    }

    let mcp_synced = !mcp_targets.is_empty();
    let targets_display: Vec<String> = target_roots
        .iter()
        .map(|p| p.display().to_string())
        .collect();
    let mut msg = if mcp_synced {
        format!(
            "已同步 {synced_skills} 项内置能力至本机技能目录，并已写入百度网盘服务配置（{}）；重启或新建外部 AI 会话即可调用。",
            mcp_targets.join("、")
        )
    } else {
        format!(
            "已同步 {synced_skills} 项内置能力至本机技能目录；重启或新建外部 AI 会话即可调用。"
        )
    };
    if !mcp_warnings.is_empty() {
        msg.push_str(&format!("（注意：{}）", mcp_warnings.join("；")));
    }
    Ok(json!({
        "ok": true,
        "syncedSkills": synced_skills,
        "mcpSynced": mcp_synced,
        "mcpTargets": mcp_targets,
        "mcpWarnings": mcp_warnings,
        "targets": targets_display,
        "message": msg,
    }))
}

fn reveal_allowed_target(backend: &Backend, kind: &str, skill_id: &str) -> Result<Value, String> {
    let target = match kind {
        "skill" => {
            let spec = SKILLS
                .iter()
                .find(|s| s.id == skill_id)
                .ok_or_else(|| "未知能力编号".to_string())?;
            let dir = resolve_skill_dir(
                &backend.engine.app_data,
                &backend.engine.resources_dir,
                spec,
            );
            if !dir.is_dir() {
                return Err(format!(
                    "能力「{}」的本地目录不存在，请检查安装包资源。",
                    spec.name
                ));
            }
            dir
        }
        _ => return Err("不支持的打开目标类型".to_string()),
    };

    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("open");
        if target.is_file() {
            cmd.arg("-R").arg(&target);
        } else {
            cmd.arg(&target);
        }
        cmd.status()
            .map_err(|e| format!("打开访达失败：{e}"))?;
    }
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("explorer");
        if target.is_file() {
            cmd.arg(format!("/select,{}", target.display()));
        } else {
            cmd.arg(&target);
        }
        cmd.status()
            .map_err(|e| format!("打开资源管理器失败：{e}"))?;
    }

    Ok(json!({ "ok": true, "path": target.display().to_string() }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn skill_specs_have_six_unique_ids_without_video() {
        assert_eq!(SKILLS.len(), 6);
        let ids: HashSet<_> = SKILLS.iter().map(|s| s.id).collect();
        assert_eq!(ids.len(), 6);
        assert!(ids.contains("xiaohongshu-product-upload"));
        assert!(ids.contains("xiaohongshu-shop-ops"));
        assert!(ids.contains("baidu-netdisk"));
        assert!(ids.contains("workbench-notes"));
        assert!(ids.contains("workbench-publish"));
        assert!(ids.contains("topic-radar"));
        assert!(!ids.contains("ip-material-video"));
    }

    #[test]
    fn resolve_skill_dir_prefers_active_overlay_before_bundled_resources() {
        let dir = tempfile::tempdir().unwrap();
        let app_data = dir.path().join("appData");
        let resources = dir.path().join("resources");
        let spec = SKILLS.iter().find(|s| s.id == "workbench-notes").unwrap();
        let bundled = resources.join(spec.rel_dir);
        fs::create_dir_all(&bundled).unwrap();
        fs::write(bundled.join("SKILL.md"), "bundled").unwrap();
        assert_eq!(resolve_skill_dir(&app_data, &resources, spec), bundled);

        let overlay = app_data.join("updates/active").join(spec.rel_dir);
        fs::create_dir_all(&overlay).unwrap();
        fs::write(overlay.join("SKILL.md"), "overlay").unwrap();
        assert_eq!(resolve_skill_dir(&app_data, &resources, spec), overlay);
    }

    #[test]
    fn bundled_node_resolves_unified_bundled_node_layout() {
        let dir = tempfile::tempdir().unwrap();
        let node = if cfg!(windows) {
            dir.path().join("bundled-node/bin/node.exe")
        } else {
            dir.path().join("bundled-node/bin/node")
        };
        fs::create_dir_all(node.parent().unwrap()).unwrap();
        fs::write(&node, b"").unwrap();
        assert_eq!(resolve_bundled_node(dir.path()), Some(node));
    }

    #[test]
    fn baidu_netdisk_configured_uses_netdisk_profile_check() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(!baidu_netdisk_configured(tmp.path()));
    }
}
