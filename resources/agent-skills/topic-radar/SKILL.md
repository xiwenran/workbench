---
name: topic-radar
description: "业务工作台选题监控 CLI Skill：基于易撰 CLI 执行多赛道采集、噪音过滤、JSONL 永久沉淀与聚合看板生成，支持任意自定义赛道词表与本地作品检索。"
---

# 工作台选题监控（topic-radar）

本技能封装了工作台「运营数据 → 选题监控」的采集、聚合与检索脚本，零数据库、零常驻守护进程，全部数据以纯文本 JSONL 与原子 JSON 保存在本机数据目录。

## 适用环境与前置条件

- **平台**：macOS / Linux（依赖 Python 3 标准库，无第三方 pip 包依赖）。
- **外部依赖**：本机需先安装并登录易撰命令行工具 `yizhuan`（若仅查询已有本地数据，则不依赖 `yizhuan`）。
- **数据目录**：默认读取 `$WORKBENCH_RADAR_DATA_DIR`，未设置时读取工作台项目目录或 `~/Documents/内容工作台/业务资料/选题监控`。

## 运行入口

```bash
WORKBENCH_APP="/Applications/工作台.app"
RADAR_CLI="$WORKBENCH_APP/Contents/Resources/agent-skills/topic-radar/scripts/yizhuan_radar_sync.py"
```

## 10 秒只读验通（安装后必跑）

```bash
python3 "$RADAR_CLI" doctor
```

体检会检查 `yizhuan` 可执行文件、数据目录与 `tracks.json` 配置状态；若某项缺失会明确报出原因而非静默返空。

## 首次复刻初始化

1. **生成默认赛道词表模板**（已有 `tracks.json` 时绝不覆盖）：
   ```bash
   python3 "$RADAR_CLI" init
   ```
   也可参考随包 `tracks.example.json` 自定义自己的赛道名称、平台列表、关键词和噪音过滤规则。
2. **手动跑一轮采集并生成工作台聚合看板**：
   ```bash
   python3 "$RADAR_CLI" fetch --trigger manual
   ```
   执行完成后，在工作台「运营数据 → 选题监控」点击「立即刷新」或直接查看即可看到最新图表与全量作品明细。
3. **仅按现有原始 JSONL 重算聚合（不消耗 API 次数）**：
   ```bash
   python3 "$RADAR_CLI" rebuild
   ```
4. **本地快速检索已入库作品（给 Agent 选题分析用，0 API 消耗）**：
   ```bash
   python3 "$RADAR_CLI" query --limit 20 --sort interaction
   python3 "$RADAR_CLI" query --track main --platform douyin --q "关键词" --limit 30
   ```

## 安全边界

- 所有采集脚本不保存、不读取任何个人账号密钥；`yizhuan` 凭据由用户本机 `yizhuan` CLI 自行管理。
- 分享给他人时只分发模板 `tracks.example.json`，不附带个人采集到的 `raw/` 数据与 `tracks.json`。
