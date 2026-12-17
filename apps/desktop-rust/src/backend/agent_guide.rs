use super::{error, products, research_radar, state_json, Backend, Body};
use http_body_util::{BodyExt, Limited};
use hyper::{body::Incoming, Method, Response, StatusCode, Uri};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
};

pub(super) enum Action {
    Snapshot,
    Reveal,
}

pub(super) fn route(method: &Method, uri: &Uri) -> Option<Action> {
    match (method, uri.path()) {
        (&Method::GET, "/api/agent-guide/snapshot") => Some(Action::Snapshot),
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
    requires_socket: bool,
    requires_yizhuan: bool,
    requires_baidu: bool,
}

const SKILLS: &[SkillSpec] = &[
    SkillSpec {
        id: "xiaohongshu-product-upload",
        name: "千帆商品上传",
        category: "商品与店铺",
        summary: "创建商品草稿、分项改价换图、维护规格与多店批量上传，自动复用已登记的网盘发货信息。",
        rel_dir: "product-workspace/skills/xiaohongshu-product-upload",
        platform_support: "支持 macOS / Windows（需开启比特浏览器与 Python 环境）",
        requires_python_deps: true,
        requires_socket: false,
        requires_yizhuan: false,
        requires_baidu: false,
    },
    SkillSpec {
        id: "xiaohongshu-shop-ops",
        name: "千帆店铺数据",
        category: "商品与店铺",
        summary: "导出千帆订单明细、拉取店铺核心经营指标，并同步维护商品分类分组。",
        rel_dir: "product-workspace/skills/xiaohongshu-shop-ops",
        platform_support: "支持 macOS / Windows（需开启比特浏览器与 Python 环境）",
        requires_python_deps: true,
        requires_socket: false,
        requires_yizhuan: false,
        requires_baidu: false,
    },
    SkillSpec {
        id: "baidu-netdisk",
        name: "百度网盘",
        category: "云盘与发货",
        summary: "复用工作台网盘授权，支持目录浏览、关键词检索、创建分享链接与文件上传。",
        rel_dir: "product-workspace/skills/baidu-netdisk",
        platform_support: "支持 macOS / Windows（随工作台内置，无需额外安装）",
        requires_python_deps: false,
        requires_socket: false,
        requires_yizhuan: false,
        requires_baidu: true,
    },
    SkillSpec {
        id: "workbench-notes",
        name: "笔记制作",
        category: "内容制作",
        summary: "调用工作台内置图文合成能力，支持课件导图、实拍合成、拼图、封面与翻页视频。",
        rel_dir: "agent-skills/workbench-notes",
        platform_support: "支持 macOS（随工作台内置，使用时保持工作台打开）",
        requires_python_deps: false,
        requires_socket: true,
        requires_yizhuan: false,
        requires_baidu: false,
    },
    SkillSpec {
        id: "workbench-publish",
        name: "笔记上传",
        category: "内容制作",
        summary: "查询发布账号、上传图文或视频素材、核对排期并写入排期表，不自动触发直接发布。",
        rel_dir: "agent-skills/workbench-publish",
        platform_support: "支持 macOS（需保持工作台打开并完成账号授权）",
        requires_python_deps: false,
        requires_socket: true,
        requires_yizhuan: false,
        requires_baidu: false,
    },
    SkillSpec {
        id: "topic-radar",
        name: "选题监控",
        category: "运营数据",
        summary: "多赛道采集、噪音过滤、本地数据汇总与快速检索，辅助日常选题决策。",
        rel_dir: "agent-skills/topic-radar",
        platform_support: "支持 macOS / Linux（查阅历史零依赖，采集需本机已登录数据源）",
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
    let exe = std::env::current_exe()
        .unwrap_or_else(|_| PathBuf::from("/Applications/工作台.app/Contents/MacOS/workbench-desktop"));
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

/// 复用商品网盘设置的唯一真源（只读判断凭据是否就绪，绝不暴露凭据内容）。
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
        "请帮我把「{}」（{}）接入你当前的外部 AI 技能目录：\n\
1. 先读取说明文档：`{}/SKILL.md`。\n\
2. 将目录 `{}` 链接或复制到你的技能目录（名称保持 `{}`），不要改写原目录。\n",
        spec.name,
        spec.id,
        skill_dir.display(),
        skill_dir.display(),
        spec.id,
    );
    if spec.requires_baidu {
        out.push_str(&format!(
            "3. 在你的外部服务配置中添加百度网盘服务：\n```json\n{mcp_json_str}\n```\n"
        ));
        out.push_str(&format!(
            "4. 运行只读校验命令确认连通（不修改任何线上数据）：\n```bash\n{verify_cmd}\n```\n"
        ));
    } else if spec.requires_python_deps {
        out.push_str(&format!(
            "3. 如本机 Python 缺少依赖，请先在独立虚拟环境安装 `{}/requirements.txt`（不要污染全局 Python）。\n\
4. 运行只读校验命令确认就绪：\n```bash\n{verify_cmd}\n```\n",
            skill_dir.display()
        ));
    } else {
        out.push_str(&format!(
            "3. 运行只读校验命令确认就绪（不修改任何业务数据）：\n```bash\n{verify_cmd}\n```\n"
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
        "请帮我把本机已安装的「业务工作台」全部 6 项内置能力与百度网盘服务接入到你当前的工具环境中（写入任何技能目录或配置文件前先向我确认路径，不要未经确认覆盖已有配置）：".to_string(),
        String::new(),
        "## 一、本机工作台路径".to_string(),
        format!("- 工作台应用：`{app_display}`"),
        format!("- 应用数据目录：`{}`", app_data.display()),
        format!("- 内置脚本运行程序：`{node_cmd}`（笔记制作与笔记上传直接使用此程序，无需另装）"),
        format!("- 选题监控数据目录：`{}`", radar_dir.display()),
        String::new(),
        "## 二、需接入的 6 项能力（请逐项链接或复制到你的技能目录并阅读各自的 SKILL.md）".to_string(),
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
    lines.push("## 三、添加百度网盘服务配置".to_string());
    lines.push("将以下配置合并到你当前工具的外部服务配置文件中：".to_string());
    lines.push(format!("```json\n{mcp_json_str}\n```"));
    lines.push(String::new());
    lines.push("## 四、按需准备的本地环境".to_string());
    lines.push("- 如需使用千帆商品上传或千帆店铺数据，请先在独立虚拟环境中安装各自目录下的 `requirements.txt`，并确认已打开比特浏览器。".to_string());
    lines.push("- 如需执行选题监控新数据采集，请确认本机已安装并登录易撰数据源工具（`yizhuan`），然后执行 `init` 生成赛道词表。".to_string());
    lines.push(String::new());
    lines.push("## 五、完成验收".to_string());
    lines.push("接入完成后，请逐项运行上方只读校验命令（不修改任何线上数据），按表格向我汇报各项就绪状态与待补齐项。".to_string());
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
    let (socket_ok, _socket_path) = socket_channel_ready();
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
            missing.push("未找到内置说明文档，请确认已安装完整正式版工作台".to_string());
        }
        if spec.requires_socket && !socket_ok {
            if cfg!(target_os = "macos") {
                missing.push("请保持工作台处于打开状态".to_string());
            } else {
                missing.push("该能力目前仅支持 macOS 版工作台".to_string());
            }
        }
        if spec.requires_python_deps && python_bin.is_none() {
            missing.push("未检测到本机 Python 3 环境，请先安装后再使用".to_string());
        }
        if spec.requires_yizhuan && yizhuan_bin.is_none() {
            missing.push("未检测到选题采集工具（不影响查阅已有历史数据）".to_string());
        }
        if spec.requires_baidu && !baidu_ok {
            missing.push("尚未完成百度网盘授权，请先前往「设置 → 外部连接 → 百度网盘」连接".to_string());
        }

        let ready = missing.is_empty();
        if ready {
            ready_count += 1;
        }
        let ready_label = if ready { "已就绪" } else { "待配置" };

        let single_prompt = build_single_skill_prompt(spec, &dir, &verify_cmd, &mcp_json_str);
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
        &mcp_json_str,
        &prompt_entries,
    );

    let doctor = json!([
        {
            "id": "workbench-socket",
            "label": "工作台运行状态",
            "ok": socket_ok,
            "detail": if socket_ok {
                "工作台正在运行，可响应外部工具联动"
            } else if cfg!(target_os = "macos") {
                "请保持正式版工作台处于打开状态"
            } else {
                "本地联动目前仅支持 macOS 版工作台"
            }
        },
        {
            "id": "bundled-node",
            "label": "内置运行环境",
            "ok": bundled_node.is_some(),
            "detail": if bundled_node.is_some() {
                "已随应用内置，无需额外安装"
            } else {
                "当前使用本机系统环境"
            }
        },
        {
            "id": "python3",
            "label": "Python 环境",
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
                "已完成授权，可直接启用百度网盘服务"
            } else {
                "请先前往「设置 → 外部连接 → 百度网盘」完成连接"
            }
        },
        {
            "id": "yizhuan-cli",
            "label": "选题采集工具",
            "ok": yizhuan_bin.is_some(),
            "detail": if yizhuan_bin.is_some() {
                "已检测到本机采集工具，可抓取最新数据"
            } else {
                "未检测到采集工具（不影响查阅已有历史数据）"
            }
        }
    ]);

    json!({
        "platform": current_platform(),
        "platformNote": if cfg!(target_os = "macos") {
            "当前系统已内置全部 6 项业务能力，外部 AI 工具直接复用工作台本机授权，不读取密钥文件。"
        } else {
            "当前系统支持千帆商品、店铺数据与百度网盘能力；笔记制作与笔记上传暂仅支持 macOS。"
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

fn reveal_allowed_target(backend: &Backend, kind: &str, skill_id: &str) -> Result<Value, String> {
    let target = match kind {
        "skill" => {
            let spec = SKILLS
                .iter()
                .find(|s| s.id == skill_id)
                .ok_or_else(|| "未知能力编号".to_string())?;
            let dir = resolve_skill_dir(backend.engine.runtime.resources(), spec);
            if !dir.is_dir() {
                return Err(format!("能力目录不存在：{}", dir.display()));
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
    fn route_excludes_removed_export_bundle() {
        let snapshot_uri: Uri = "/api/agent-guide/snapshot".parse().unwrap();
        let reveal_uri: Uri = "/api/agent-guide/reveal".parse().unwrap();
        let export_uri: Uri = "/api/agent-guide/export-bundle".parse().unwrap();
        assert!(matches!(route(&Method::GET, &snapshot_uri), Some(Action::Snapshot)));
        assert!(matches!(route(&Method::POST, &reveal_uri), Some(Action::Reveal)));
        assert!(route(&Method::POST, &export_uri).is_none());
    }

    #[test]
    fn baidu_netdisk_configured_uses_netdisk_profile_check() {
        let tmp = tempfile::tempdir().unwrap();
        // 空目录尚未保存凭据，应返回 false
        assert!(!baidu_netdisk_configured(tmp.path()));
    }
}
