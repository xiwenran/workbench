use super::{error, research_radar, state_json, Backend, Body};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Method, Response, StatusCode, Uri};
use serde_json::{json, Value};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

pub(super) enum Action {
    Snapshot,
    ExportBundle,
    Reveal,
}

pub(super) fn route(method: &Method, uri: &Uri) -> Option<Action> {
    match (method, uri.path()) {
        (&Method::GET, "/api/agent-guide/snapshot") => Some(Action::Snapshot),
        (&Method::POST, "/api/agent-guide/export-bundle") => Some(Action::ExportBundle),
        (&Method::POST, "/api/agent-guide/reveal") => Some(Action::Reveal),
        _ => None,
    }
}

pub(super) async fn handle(
    backend: Arc<Backend>,
    action: Action,
    body: Incoming,
) -> Response<Body> {
    match action {
        Action::Snapshot => {
            state_json(backend, |backend| Ok(build_snapshot(backend))).await
        }
        Action::ExportBundle => {
            state_json(backend, |backend| export_share_bundle(backend).map_err(Into::into)).await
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
            let bundle_name = input["bundleName"].as_str().unwrap_or("").to_string();
            let kind = target_kind.to_string();
            state_json(backend, move |backend| {
                reveal_allowed_target(backend, &kind, &skill_id, &bundle_name).map_err(Into::into)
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
    requires_socket: bool,
    requires_yizhuan: bool,
    requires_baidu: bool,
}

const SKILLS: &[SkillSpec] = &[
    SkillSpec {
        id: "xiaohongshu-product-upload",
        name: "千帆商品上传",
        category: "商品与店铺",
        summary: "创建草稿、分项改价／换图／新增规格、单品特价与多店批量执行，复用已核验网盘发货登记。",
        rel_dir: "product-workspace/skills/xiaohongshu-product-upload",
        platform_support: "macOS / Windows（需 Python 3 + Playwright + Pillow + 比特浏览器）",
        requires_python_deps: true,
        requires_socket: false,
        requires_yizhuan: false,
        requires_baidu: false,
    },
    SkillSpec {
        id: "xiaohongshu-shop-ops",
        name: "千帆店铺经营数据",
        category: "商品与店铺",
        summary: "只读优先导出千帆订单明细、拉取数据中心核心指标并同步维护店铺商品分类分组。",
        rel_dir: "product-workspace/skills/xiaohongshu-shop-ops",
        platform_support: "macOS / Windows（需 Python 3 + Playwright + 比特浏览器）",
        requires_python_deps: true,
        requires_socket: false,
        requires_yizhuan: false,
        requires_baidu: false,
    },
    SkillSpec {
        id: "baidu-netdisk",
        name: "百度网盘 MCP 与上传",
        category: "云盘与发货",
        summary: "提供官方百度网盘 stdio MCP（列目录／搜索／建分享链）与分片上传 CLI，复用工作台已登录授权。",
        rel_dir: "product-workspace/skills/baidu-netdisk",
        platform_support: "macOS / Windows（随工作台二进制内置，零额外依赖）",
        requires_python_deps: false,
        requires_socket: false,
        requires_yizhuan: false,
        requires_baidu: true,
    },
    SkillSpec {
        id: "workbench-notes",
        name: "笔记制作与图文合成",
        category: "内容生产",
        summary: "调用运行中工作台的融景引擎，完成 PPT/Word 导图、大屏实拍合成、拼图、双页封面与翻页视频。",
        rel_dir: "agent-skills/workbench-notes",
        platform_support: "macOS（内置随包 Node，需保持工作台运行）",
        requires_python_deps: false,
        requires_socket: true,
        requires_yizhuan: false,
        requires_baidu: false,
    },
    SkillSpec {
        id: "workbench-publish",
        name: "笔记上传与排期建档",
        category: "内容生产",
        summary: "查询发布账号、扫描上传图文/视频素材、排期校验预览、确认写入飞书并回读原任务，不越权触发本机发布。",
        rel_dir: "agent-skills/workbench-publish",
        platform_support: "macOS（内置随包 Node，需保持工作台运行并授权飞书／蚁小二）",
        requires_python_deps: false,
        requires_socket: true,
        requires_yizhuan: false,
        requires_baidu: false,
    },
    SkillSpec {
        id: "topic-radar",
        name: "选题监控数据同步与检索",
        category: "运营数据",
        summary: "基于易撰 CLI 多赛道抓数、噪音过滤、JSONL 永久沉淀与聚合看板生成，支持本地零消耗作品检索。",
        rel_dir: "agent-skills/topic-radar",
        platform_support: "macOS / Linux（Python 3 标准库；采集需本机登录易撰 CLI）",
        requires_python_deps: false,
        requires_socket: false,
        requires_yizhuan: true,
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
            if !dirs.iter().any(|d| d == &seg) {
                dirs.push(seg);
            }
        }
    }
    for dir in dirs {
        let candidate = dir.join(binary);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn resolve_executable_and_bundle() -> (PathBuf, Option<PathBuf>) {
    let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("/Applications/工作台.app/Contents/MacOS/workbench-desktop"));
    let bundle = exe
        .parent()
        .filter(|p| p.file_name().is_some_and(|n| n == "MacOS"))
        .and_then(|p| p.parent())
        .filter(|p| p.file_name().is_some_and(|n| n == "Contents"))
        .and_then(|p| p.parent())
        .map(Path::to_path_buf);
    (exe, bundle)
}

fn resolve_skill_dir(resources: &Path, spec: &SkillSpec) -> PathBuf {
    let direct = resources.join(spec.rel_dir);
    if direct.is_dir() {
        return direct;
    }
    // 开发模式回退到仓库根目录的 resources/
    if let Some(repo_res) = resources.parent().and_then(Path::parent).map(|p| p.join("resources").join(spec.rel_dir)) {
        if repo_res.is_dir() {
            return repo_res;
        }
    }
    direct
}

fn resolve_bundled_node(resources: &Path) -> Option<PathBuf> {
    let candidates = [
        resources.join("wechat-runtime/bin/node"),
        resources.join("wechat-runtime/node.exe"),
    ];
    candidates.into_iter().find(|p| p.is_file())
}

fn socket_channel_ready() -> (bool, Option<String>) {
    #[cfg(target_os = "macos")]
    {
        let uid = unsafe { libc::geteuid() };
        let Ok(tmp) = dunce::canonicalize("/tmp") else {
            return (false, None);
        };
        let dir = tmp.join(format!("workbench-publish-{uid}"));
        for channel in ["production", "candidate", "development"] {
            let sock = dir.join(format!("{channel}.sock"));
            if fs::symlink_metadata(&sock).is_ok() {
                return (true, Some(sock.display().to_string()));
            }
        }
        (false, None)
    }
    #[cfg(not(target_os = "macos"))]
    {
        (false, None)
    }
}

fn baidu_netdisk_configured(app_data: &Path) -> bool {
    let candidates = [
        app_data.join("state/baidu-netdisk.json"),
        app_data.join("baidu-netdisk.json"),
        app_data.join("state/settings.json"),
    ];
    for path in candidates {
        if let Ok(text) = fs::read_to_string(&path) {
            if path.ends_with("settings.json") {
                if let Ok(v) = serde_json::from_str::<Value>(&text) {
                    if v.pointer("/integrations/baiduNetdisk/accessToken").is_some()
                        || v.pointer("/integrations/baiduNetdisk/refreshToken").is_some()
                        || v.pointer("/integrations/baiduNetdisk/accountId").is_some()
                    {
                        return true;
                    }
                }
            } else if text.len() > 20 {
                return true;
            }
        }
    }
    false
}

fn build_verify_command(
    spec: &SkillSpec,
    skill_dir: &Path,
    exe: &Path,
    app_data: &Path,
    node_cmd: &str,
    radar_dir: &Path,
) -> String {
    match spec.id {
        "xiaohongshu-product-upload" => format!(
            "python3 \"{}/scripts/upload.py\" doctor",
            skill_dir.display()
        ),
        "xiaohongshu-shop-ops" => format!(
            "python3 \"{}/scripts/shop_ops.py\" --help",
            skill_dir.display()
        ),
        "baidu-netdisk" => format!(
            "printf '%s\\n' '{{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}}' | \"{}\" --mcp-baidu-netdisk \"{}\"",
            exe.display(),
            app_data.display()
        ),
        "workbench-notes" => format!(
            "\"{node_cmd}\" \"{}/scripts/workbench-notes.mjs\" context",
            skill_dir.display()
        ),
        "workbench-publish" => format!(
            "\"{node_cmd}\" \"{}/scripts/workbench-publish.mjs\" accounts",
            skill_dir.display()
        ),
        "topic-radar" => format!(
            "python3 \"{}/scripts/yizhuan_radar_sync.py\" doctor --data-dir \"{}\"",
            skill_dir.display(),
            radar_dir.display()
        ),
        _ => String::new(),
    }
}

fn build_single_skill_prompt(
    spec: &SkillSpec,
    skill_dir: &Path,
    verify_cmd: &str,
    mcp_json_str: &str,
) -> String {
    let mut out = format!(
        "请帮我把「{}」（{}）接入你当前的 Agent 技能目录：\n\
1. 先读取规范文档：`{}/SKILL.md`。\n\
2. 将技能目录 `{}` 链接或复制到你当前工具的 skills 目录（名称保持 `{}`），不要改写原目录。\n",
        spec.name,
        spec.id,
        skill_dir.display(),
        skill_dir.display(),
        spec.id,
    );
    if spec.requires_baidu {
        out.push_str(&format!(
            "3. 在你的 MCP 配置中添加百度网盘 MCP 服务：\n```json\n{mcp_json_str}\n```\n"
        ));
        out.push_str(&format!(
            "4. 运行只读验通命令确认连通（不修改任何线上数据）：\n```bash\n{verify_cmd}\n```\n"
        ));
    } else if spec.requires_python_deps {
        out.push_str(&format!(
            "3. 如本机 Python 缺少依赖，请先在独立虚拟环境安装 `{}/requirements.txt`（不要污染全局 Python）。\n\
4. 运行只读体检命令确认就绪：\n```bash\n{verify_cmd}\n```\n",
            skill_dir.display()
        ));
    } else {
        out.push_str(&format!(
            "3. 运行只读验通命令确认就绪（不修改任何业务数据）：\n```bash\n{verify_cmd}\n```\n"
        ));
    }
    out.push_str("完成后汇报检查结果，如有缺项请给出下一步操作提示。");
    out
}

fn build_master_prompt(
    app_display: &str,
    node_cmd: &str,
    app_data: &Path,
    radar_dir: &Path,
    mcp_json_str: &str,
    skill_entries: &[(String, String, PathBuf, String)],
) -> String {
    let mut lines = vec![
        "请帮我把本机已安装的「业务工作台」小红书全链路 6 项技能和百度网盘 MCP 接入到你当前使用的 Agent 环境中（全程先向我确认要写入的 skills 目录和 MCP 配置文件路径，不要未经确认覆盖我已有配置）：".to_string(),
        String::new(),
        "## 一、本机工作台真实路径".to_string(),
        format!("- 工作台应用：`{app_display}`"),
        format!("- 应用数据目录：`{}`", app_data.display()),
        format!("- 随包 Node 运行时：`{node_cmd}`（笔记制作与笔记上传直接使用此 Node，无需另装）"),
        format!("- 选题监控数据目录：`{}`", radar_dir.display()),
        String::new(),
        "## 二、需接入的 6 项技能（请逐项链接或复制到你的 skills 目录并阅读各自的 SKILL.md）".to_string(),
    ];
    for (idx, (id, name, dir, verify)) in skill_entries.iter().enumerate() {
        lines.push(format!(
            "{}. **{}** (`{}`)\n   - 目录：`{}`\n   - 10 秒只读验通：`{}`",
            idx + 1,
            name,
            id,
            dir.display(),
            verify
        ));
    }
    lines.push(String::new());
    lines.push("## 三、注册百度网盘官方 MCP 服务".to_string());
    lines.push("将以下配置合并到你的 MCP 配置文件中（兼容 Claude Code / Codex / Cursor / Antigravity）：".to_string());
    lines.push(format!("```json\n{mcp_json_str}\n```"));
    lines.push(String::new());
    lines.push("## 四、可选环境初始化（仅千帆两项与选题监控需要）".to_string());
    lines.push("- 如需运行千帆商品上传／店铺数据导出，请先为它们在独立 `.venv` 中安装各自目录下的 `requirements.txt`（包含 `playwright` 与 `Pillow`），并确认已打开比特浏览器。".to_string());
    lines.push("- 如需运行选题监控自动采集，请先确认本机已安装并登录易撰 CLI（`yizhuan`），然后执行 `init` 生成赛道词表模板。".to_string());
    lines.push(String::new());
    lines.push("## 五、收尾验真".to_string());
    lines.push("安装完成后，请逐项运行上方「10 秒只读验通」命令（纯只读、不提交线上数据），按表格向我汇报哪几项已通、哪几项还缺什么前置登录。".to_string());
    lines.join("\n")
}

fn build_snapshot(backend: &Backend) -> Value {
    let resources = backend.engine.runtime.resources();
    let home = &backend.engine.home;
    let app_data = &backend.engine.app_data;
    let (exe, bundle) = resolve_executable_and_bundle();
    let app_display = bundle
        .as_ref()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| exe.display().to_string());
    let bundled_node = resolve_bundled_node(resources);
    let node_cmd = bundled_node
        .as_ref()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| "node".to_string());
    let python_bin = find_in_path(home, "python3");
    let yizhuan_bin = find_in_path(home, "yizhuan");
    let (socket_ok, socket_path) = socket_channel_ready();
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

    let mut skills_json = Vec::new();
    let mut prompt_entries = Vec::new();
    let mut ready_count = 0usize;

    for spec in SKILLS {
        let dir = resolve_skill_dir(resources, spec);
        let skill_file = dir.join("SKILL.md");
        let file_exists = skill_file.is_file();
        let markdown = fs::read_to_string(&skill_file).unwrap_or_default();
        let verify_cmd = build_verify_command(spec, &dir, &exe, app_data, &node_cmd, &radar_dir);

        let mut missing = Vec::new();
        if !file_exists {
            missing.push("随包技能文档未找到，请确认已安装完整正式版".to_string());
        }
        if spec.requires_socket && !socket_ok {
            if cfg!(target_os = "macos") {
                missing.push("工作台本机受控通道未就绪（请确认正式版工作台正在运行）".to_string());
            } else {
                missing.push("当前系统暂不支持 Unix Socket 本机通道（目前支持 macOS）".to_string());
            }
        }
        if spec.requires_python_deps && python_bin.is_none() {
            missing.push("未检测到 python3，请先安装 Python 3 并创建虚拟环境安装 requirements.txt".to_string());
        }
        if spec.requires_yizhuan && yizhuan_bin.is_none() {
            missing.push("未检测到 yizhuan 命令行工具（本地查询已有数据不受影响，采集需安装并登录易撰 CLI）".to_string());
        }
        if spec.requires_baidu && !baidu_ok {
            missing.push("工作台尚未完成百度网盘授权（请在「设置 → 外部连接 → 百度网盘」连接）".to_string());
        }

        let ready = missing.is_empty();
        if ready {
            ready_count += 1;
        }
        let ready_label = if ready {
            if spec.requires_python_deps {
                "随包已就绪（需确认比特浏览器与虚拟环境）"
            } else {
                "已就绪"
            }
        } else {
            "待补齐前置条件"
        };

        let single_prompt = build_single_skill_prompt(spec, &dir, &verify_cmd, &mcp_json_str);
        prompt_entries.push((spec.id.to_string(), spec.name.to_string(), dir.clone(), verify_cmd.clone()));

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
        &mcp_json_str,
        &prompt_entries,
    );

    let doctor = json!([
        {
            "id": "workbench-socket",
            "label": "工作台受控本机通道",
            "ok": socket_ok,
            "detail": socket_path.unwrap_or_else(|| if cfg!(target_os = "macos") { "未检测到运行中的本机通道".into() } else { "仅支持 macOS 正式版".into() })
        },
        {
            "id": "bundled-node",
            "label": "随包 Node 运行时",
            "ok": bundled_node.is_some(),
            "detail": bundled_node.as_ref().map(|p| p.display().to_string()).unwrap_or_else(|| "开发模式将回退系统 node".into())
        },
        {
            "id": "python3",
            "label": "Python 3 环境",
            "ok": python_bin.is_some(),
            "detail": python_bin.as_ref().map(|p| p.display().to_string()).unwrap_or_else(|| "未检测到 python3".into())
        },
        {
            "id": "baidu-netdisk",
            "label": "百度网盘授权",
            "ok": baidu_ok,
            "detail": if baidu_ok { "已配置，可直接启用网盘 MCP" } else { "请先在「外部连接 → 百度网盘」完成连接" }
        },
        {
            "id": "yizhuan-cli",
            "label": "易撰 CLI（选题采集）",
            "ok": yizhuan_bin.is_some(),
            "detail": yizhuan_bin.as_ref().map(|p| p.display().to_string()).unwrap_or_else(|| "未检测到 yizhuan（仅影响拉新数据，不影响查历史）".into())
        }
    ]);

    json!({
        "platform": current_platform(),
        "platformNote": if cfg!(target_os = "macos") {
            "当前为 macOS 环境，全部 6 项小红书业务技能均已内置随包；外部 Agent 复用工作台受控接口，不接触密钥文件，非发布主机仍拦截直接发布。"
        } else {
            "当前系统支持千帆商品／店铺与百度网盘 MCP；笔记制作与笔记上传本机通道目前仅支持 macOS 正式版。"
        },
        "readyCount": ready_count,
        "totalCount": SKILLS.len(),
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
        "doctor": doctor,
        "skills": skills_json,
        "masterPrompt": master_prompt
    })
}

fn should_skip_export_entry(name: &str) -> bool {
    matches!(
        name,
        "__pycache__" | ".DS_Store" | "tests" | "node_modules" | ".git" | ".venv" | ".pytest_cache"
    ) || name.ends_with(".pyc")
        || name.ends_with(".pyo")
        || name.starts_with(".env")
}

fn scan_sensitive_text(rel_path: &str, text: &str) -> Result<(), String> {
    let fixed_patterns = [
        ("/Users/", "本地 macOS 用户名绝对路径"),
        ("C:\\Users\\", "本地 Windows 用户名绝对路径"),
        ("AIza", "疑似 Google API 密钥"),
        ("Bearer ", "疑似 Bearer 令牌"),
    ];
    for (needle, label) in fixed_patterns {
        if text.contains(needle) {
            return Err(format!("脱敏检查拦截：{rel_path} 包含{label}（{needle}），已中止导出"));
        }
    }
    // 精准匹配独立 API Key 前缀 sk-（排除 --netdisk-upload、task- 等普通英文词）
    let bytes = text.as_bytes();
    let mut i = 0;
    while i + 15 <= bytes.len() {
        if &bytes[i..i + 3] == b"sk-" {
            let prev_is_word = i > 0 && (bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_');
            if !prev_is_word {
                let tail = &bytes[i + 3..];
                let token_len = tail
                    .iter()
                    .take_while(|b| b.is_ascii_alphanumeric() || **b == b'-' || **b == b'_')
                    .count();
                if token_len >= 12 {
                    return Err(format!("脱敏检查拦截：{rel_path} 包含疑似 API 密钥（sk-...），已中止导出"));
                }
            }
        }
        i += 1;
    }
    Ok(())
}

fn collect_skill_files(root: &Path, base: &Path, out: &mut Vec<(String, PathBuf)>) -> Result<(), String> {
    let entries = fs::read_dir(root)
        .map_err(|e| format!("读取技能目录失败（{}）：{e}", root.display()))?;
    let mut sorted: Vec<_> = entries.filter_map(Result::ok).collect();
    sorted.sort_by_key(|e| e.file_name());
    for entry in sorted {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if should_skip_export_entry(&name_str) {
            continue;
        }
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)
            .map_err(|e| format!("读取文件元数据失败（{}）：{e}", path.display()))?;
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            collect_skill_files(&path, base, out)?;
        } else if meta.is_file() {
            let rel = path
                .strip_prefix(base)
                .map_err(|_| "计算相对路径失败".to_string())?
                .to_string_lossy()
                .replace('\\', "/");
            out.push((rel, path));
        }
    }
    Ok(())
}

fn build_portable_readme() -> String {
    r#"# 业务工作台 · 小红书全链路 Agent 技能分享包（6 项通用版）

本分享包由「业务工作台」自动脱敏导出，**不含任何个人账号、密钥或本机绝对路径**。配合 `工作台.app` 安装包即可在另一台电脑上稳定复刻使用。

## 一、包含的 6 项技能

1. `xiaohongshu-product-upload`：千帆商品创建、改价、换图、规格维护与多店批量上传
2. `xiaohongshu-shop-ops`：千帆订单导出、数据中心指标拉取与商品分类分组
3. `baidu-netdisk`：官方百度网盘 stdio MCP 与受控分片上传
4. `workbench-notes`：笔记图文合成、融景模板嵌入、双页封面与翻页预览视频（macOS，复用随包 Node）
5. `workbench-publish`：笔记校验、排期预览、上传建档与原任务回读（macOS，复用随包 Node，不越权发布）
6. `topic-radar`：易撰多赛道选题采集、去噪聚合与本地零消耗检索

## 二、复刻上手 4 步走

### 第 1 步：安装并启动工作台
将 `工作台.app` 拖入 `/Applications/` 并打开，按「设置」依次完成你自己的登录授权（飞书、蚁小二、百度网盘等）。

### 第 2 步：把工作台设置页里的「完整接入提示词」发给你的 Agent
打开 `工作台.app → 设置 → Agent 接入`，点击 **「复制完整接入提示词」**，粘贴发给你常用的 Agent（Claude Code / Codex / Cursor / Antigravity）。该提示词会自动带上你这台电脑的真实应用路径、随包 Node 路径和百度网盘 MCP 配置。

### 第 3 步：按需准备两项外部依赖
- **千帆商品上传 / 店铺数据**：需要 Python 3、比特浏览器，并在独立虚拟环境安装对应技能目录下的 `requirements.txt`（包含 `playwright` 与 `Pillow`）。
- **选题监控采集**：需要安装并登录易撰 CLI（`yizhuan`），首次运行 `python3 scripts/yizhuan_radar_sync.py init` 生成你的赛道词表 `tracks.json`（参考 `tracks.example.json`）。
- **百度网盘 MCP / 笔记制作 / 笔记上传**：均随 `工作台.app` 内置运行环境，无需额外安装 Node 或第三方包。

### 第 4 步：跑 10 秒只读验通
让你的 Agent 逐项运行每个 `SKILL.md` 里的只读验通命令（例如 `accounts`、`context`、`doctor`、`tools/list`），确认全部绿灯即可投入日常使用。
"#
    .to_string()
}

fn export_share_bundle_to(resources: &Path, output_dir: &Path) -> Result<Value, String> {
    fs::create_dir_all(output_dir)
        .map_err(|e| format!("无法创建导出目录 {}：{e}", output_dir.display()))?;
    let now = time::OffsetDateTime::now_utc()
        .to_offset(time::UtcOffset::from_hms(8, 0, 0).unwrap_or(time::UtcOffset::UTC));
    let stamp = format!(
        "{:04}{:02}{:02}-{:02}{:02}{:02}",
        now.year(),
        u8::from(now.month()),
        now.day(),
        now.hour(),
        now.minute(),
        now.second()
    );
    let file_name = format!("工作台-Agent技能分享包-{stamp}.zip");
    let target_path = output_dir.join(&file_name);
    let tmp_path = output_dir.join(format!(".{file_name}.tmp"));

    let mut collected: Vec<(String, Vec<u8>)> = Vec::new();
    let readme = build_portable_readme();
    scan_sensitive_text("README-接入与复刻指南.md", &readme)?;
    collected.push(("README-接入与复刻指南.md".to_string(), readme.into_bytes()));

    let mut skill_count = 0usize;
    for spec in SKILLS {
        let dir = resolve_skill_dir(resources, spec);
        if !dir.is_dir() {
            return Err(format!("随包技能目录缺失：{}（{}）", spec.id, dir.display()));
        }
        let mut files = Vec::new();
        collect_skill_files(&dir, &dir, &mut files)?;
        if files.is_empty() {
            return Err(format!("技能目录为空：{}", spec.id));
        }
        skill_count += 1;
        for (rel, full_path) in files {
            let zip_entry = format!("skills/{}/{}", spec.id, rel);
            let bytes = fs::read(&full_path)
                .map_err(|e| format!("读取文件失败（{}）：{e}", full_path.display()))?;
            if let Ok(text) = std::str::from_utf8(&bytes) {
                scan_sensitive_text(&zip_entry, text)?;
            }
            collected.push((zip_entry, bytes));
        }
    }

    // 开发模式下若 scripts/workbench-*.mjs 尚未打包进 agent-skills，从仓库唯一真源补齐
    let repo_root = [resources.parent(), resources.parent().and_then(Path::parent)]
        .into_iter()
        .flatten()
        .find(|p| p.join("scripts/workbench-notes.mjs").is_file());
    if let Some(repo_root) = repo_root {
        let extra = [
            ("skills/workbench-notes/scripts/workbench-notes.mjs", repo_root.join("scripts/workbench-notes.mjs")),
            ("skills/workbench-notes/scripts/workbench-publish.mjs", repo_root.join("scripts/workbench-publish.mjs")),
            ("skills/workbench-publish/scripts/workbench-publish.mjs", repo_root.join("scripts/workbench-publish.mjs")),
        ];
        for (entry_name, src) in extra {
            if !collected.iter().any(|(name, _)| name == entry_name) && src.is_file() {
                let bytes = fs::read(&src)
                    .map_err(|e| format!("读取随包脚本失败（{}）：{e}", src.display()))?;
                if let Ok(text) = std::str::from_utf8(&bytes) {
                    scan_sensitive_text(entry_name, text)?;
                }
                collected.push((entry_name.to_string(), bytes));
            }
        }
    }

    let file = fs::File::create(&tmp_path)
        .map_err(|e| format!("创建分享包文件失败：{e}"))?;
    let mut writer = ZipWriter::new(file);
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    for (entry_name, bytes) in &collected {
        writer
            .start_file(entry_name, options)
            .map_err(|e| format!("写入压缩项失败（{entry_name}）：{e}"))?;
        writer
            .write_all(bytes)
            .map_err(|e| format!("写入压缩内容失败（{entry_name}）：{e}"))?;
    }
    writer
        .finish()
        .map_err(|e| format!("封装分享包 ZIP 失败：{e}"))?;
    fs::rename(&tmp_path, &target_path)
        .map_err(|e| format!("保存分享包失败：{e}"))?;

    let size_bytes = fs::metadata(&target_path).map(|m| m.len()).unwrap_or(0);
    Ok(json!({
        "ok": true,
        "fileName": file_name,
        "path": target_path.display().to_string(),
        "skillCount": skill_count,
        "fileCount": collected.len(),
        "sizeBytes": size_bytes,
        "sanitized": true
    }))
}

fn export_share_bundle(backend: &Backend) -> Result<Value, String> {
    let downloads = backend.engine.home.join("Downloads");
    export_share_bundle_to(backend.engine.runtime.resources(), &downloads)
}

fn reveal_allowed_target(
    backend: &Backend,
    kind: &str,
    skill_id: &str,
    bundle_name: &str,
) -> Result<Value, String> {
    let target = match kind {
        "skill" => {
            let spec = SKILLS
                .iter()
                .find(|s| s.id == skill_id)
                .ok_or_else(|| "未知技能编号".to_string())?;
            let dir = resolve_skill_dir(backend.engine.runtime.resources(), spec);
            if !dir.is_dir() {
                return Err(format!("技能目录不存在：{}", dir.display()));
            }
            dir
        }
        "bundle" => {
            if bundle_name.is_empty()
                || bundle_name.contains('/')
                || bundle_name.contains('\\')
                || bundle_name.contains("..")
                || !bundle_name.starts_with("工作台-Agent技能分享包-")
                || !bundle_name.ends_with(".zip")
            {
                return Err("分享包文件名无效".to_string());
            }
            let path = backend.engine.home.join("Downloads").join(bundle_name);
            if !path.is_file() {
                return Err("未找到对应的分享包文件".to_string());
            }
            path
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
    fn sanitize_blocks_personal_paths_and_secrets() {
        assert!(scan_sensitive_text("SKILL.md", "正常通用文档 ~/Documents/工作台 --netdisk-upload").is_ok());
        assert!(scan_sensitive_text("SKILL.md", "禁止出现 /Users/alice/secret").is_err());
        assert!(scan_sensitive_text("SKILL.md", "key = sk-1234567890abcdef").is_err());
        assert!(scan_sensitive_text("SKILL.md", "key = AIzaSyFakeKey").is_err());
    }

    #[test]
    fn export_real_repo_skills_passes_sanitization_and_contains_all_six() {
        let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(Path::parent)
            .unwrap()
            .to_path_buf();
        let res = repo_root.join("resources");
        let tmp = tempfile::tempdir().unwrap();
        let receipt = export_share_bundle_to(&res, tmp.path()).unwrap();
        assert_eq!(receipt["ok"], true);
        assert_eq!(receipt["skillCount"], 6);
        assert_eq!(receipt["sanitized"], true);
        let zip_path = PathBuf::from(receipt["path"].as_str().unwrap());
        let file = fs::File::open(&zip_path).unwrap();
        let mut archive = zip::ZipArchive::new(file).unwrap();
        let names: Vec<String> = (0..archive.len())
            .map(|i| archive.by_index(i).unwrap().name().to_string())
            .collect();
        for expected in [
            "README-接入与复刻指南.md",
            "skills/xiaohongshu-product-upload/SKILL.md",
            "skills/xiaohongshu-shop-ops/SKILL.md",
            "skills/baidu-netdisk/SKILL.md",
            "skills/workbench-notes/SKILL.md",
            "skills/workbench-notes/scripts/workbench-notes.mjs",
            "skills/workbench-publish/SKILL.md",
            "skills/workbench-publish/scripts/workbench-publish.mjs",
            "skills/topic-radar/SKILL.md",
            "skills/topic-radar/scripts/yizhuan_radar_sync.py",
            "skills/topic-radar/tracks.example.json",
        ] {
            assert!(names.iter().any(|n| n == expected), "missing zip entry: {expected}");
        }
    }

    #[test]
    fn export_bundle_packages_all_six_skills_cleanly() {
        let tmp = tempfile::tempdir().unwrap();
        let res = tmp.path().join("resources");
        for spec in SKILLS {
            let dir = res.join(spec.rel_dir);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("SKILL.md"), format!("# {}\n通用说明\n", spec.name)).unwrap();
        }
        let out_dir = tmp.path().join("out");
        let receipt = export_share_bundle_to(&res, &out_dir).unwrap();
        assert_eq!(receipt["ok"], true);
        assert_eq!(receipt["skillCount"], 6);
        assert_eq!(receipt["sanitized"], true);
        let zip_path = PathBuf::from(receipt["path"].as_str().unwrap());
        assert!(zip_path.is_file());
        let file = fs::File::open(&zip_path).unwrap();
        let mut archive = zip::ZipArchive::new(file).unwrap();
        let names: Vec<String> = (0..archive.len())
            .map(|i| archive.by_index(i).unwrap().name().to_string())
            .collect();
        assert!(names.iter().any(|n| n == "README-接入与复刻指南.md"));
        assert!(names.iter().any(|n| n == "skills/topic-radar/SKILL.md"));
        assert!(names.iter().any(|n| n == "skills/workbench-publish/SKILL.md"));
    }
}
