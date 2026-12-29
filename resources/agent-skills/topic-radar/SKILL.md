---
name: topic-radar
description: "业务工作台选题参考 CLI Skill：支持本地 JSON 与 CSV 标准快照导入、可选外部采集适配器抓取、干扰词过滤、JSONL 持久化存储与聚合看板生成。"
---

# 工作台选题参考（topic-radar）

本技能封装了工作台「运营数据 -> 选题参考」的本地快照导入、可选采集、聚合与检索脚本，零数据库、零常驻守护进程，数据以纯文本 JSONL 与原子 JSON 保存在本机数据目录。

## 适用环境与前置条件

- **平台与独立复现**：单文件夹零工作台依赖即发即用，支持 macOS、Windows、Linux（仅依赖 Python 3 标准库，无第三方 pip 包依赖）。拷贝本技能目录后即可直接运行 `python3 scripts/yizhuan_radar_sync.py doctor`。
- **数据源解耦**：默认支持通过 `import` 导入本地标准 JSON 或 CSV 选题快照；如需自动在线抓取，可按需安装可选采集工具 `yizhuan`（未安装时不影响本地快照导入与看板浏览）。
- **数据目录**：优先读取 `$TOPIC_RADAR_DATA_DIR` 或 `$WORKBENCH_RADAR_DATA_DIR`；未设置时，若已存在 `~/Documents/内容工作台/业务资料/选题监控` 则兼容沿用，否则默认使用 `~/.topic-radar/data`。

## 运行入口

独立目录即发即用（推荐）：

```bash
RADAR_CLI="scripts/yizhuan_radar_sync.py"
python3 "$RADAR_CLI" doctor
```

随工作台调用示例（macOS）：

```bash
WORKBENCH_APP="/Applications/工作台.app"
RADAR_CLI="$WORKBENCH_APP/Contents/Resources/agent-skills/topic-radar/scripts/yizhuan_radar_sync.py"
```

Windows PowerShell 示例：

```powershell
$RADAR_CLI = "$env:LOCALAPPDATA\Programs\ContentWorkbench\resources\agent-skills\topic-radar\scripts\yizhuan_radar_sync.py"
```

## 只读环境检查

```bash
python3 "$RADAR_CLI" doctor
```

体检输出数据目录、主题分组配置及可选采集器状态；未安装外部采集器时仍返回 `localModeAvailable: true`。

## 常用操作流程

1. **初始化默认主题分组模板**（已有配置时不覆盖）：
   ```bash
   python3 "$RADAR_CLI" init
   ```
   可参考随包 `tracks.example.json` 配置主题分组名称、平台列表、关键词与干扰过滤规则（兼容 `themes.json` 与 `tracks.json`）。
2. **导入本地标准 JSON 或 CSV 选题快照**：
   ```bash
   python3 "$RADAR_CLI" import --file <快照文件.json|csv> --theme main
   ```
   导入后自动更新 `raw/works.jsonl`、`snapshots/` 与工作台「运营数据 -> 选题参考」聚合看板。
3. **通过可选采集适配器抓取并生成聚合看板**（需本机已配置 `yizhuan`）：
   ```bash
   python3 "$RADAR_CLI" fetch --trigger manual
   ```
4. **按现有 JSONL 重算聚合看板（不消耗 API 次数）**：
   ```bash
   python3 "$RADAR_CLI" rebuild
   ```
5. **本地检索已入库作品（0 API 消耗）**：
   ```bash
   python3 "$RADAR_CLI" query --limit 20 --sort interaction
   python3 "$RADAR_CLI" query --theme main --platform douyin --q "关键词" --limit 30
   ```

## 安全边界

- 所有脚本不保存、不读取个人账号密钥；外部采集工具凭据由对应工具自行管理。
- 分发配置模板时仅共享 `tracks.example.json`，不附带个人本地采集数据与 `raw/` 目录。
