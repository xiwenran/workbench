---
name: workbench-publish
description: "业务工作台笔记上传与排期建档 CLI Skill：通过本机 127.0.0.1 受控通道调用运行中的工作台，完成发布账号查询、素材登记与上传、排期校验预览、确认建档与原任务回读，不触碰密钥也不越权发布。"
---

# 工作台笔记上传与排期建档（workbench-publish）

本技能通过工作台受控本机回环通道调用「发布管理」建档接口，负责素材校验、预览、排期写入飞书与原任务核对，不绕过工作台发布主机的防重发控制。

## 适用环境与前置条件

- **平台与引擎形态**：支持 macOS 与 Windows 桌面端工作台、零窗口完整后台桥 `workbench-desktop --headless-bridge`（无 GUI/WebView 即可完整支持笔记制作与素材流式上传建档），以及零 Tauri 云端轻量引擎 `workbench-publish-server --data-dir <数据目录> --bridge-only --bridge-channel production`（仅开放 `context`、`status`、`accounts`、`records`、`product-cards`），均通过 `127.0.0.1` 回环接口与握手文件 `{app_data}/bridge/{channel}.json` 通讯。
- **无头引擎握手路径与 `--app-data` 必传说明**：当连接无头引擎 `workbench-publish-server --data-dir <数据目录> --bridge-only --bridge-channel production` 时，握手文件位于 `<数据目录>/app-data/bridge/production.json`，所有客户端命令须显式附加 `--app-data <数据目录>/app-data`（连接桌面工作台或 `workbench-desktop --headless-bridge` 则自动发现默认 `appData`，无需传该参数）。
- **前置**：启动桌面工作台、`--headless-bridge` 无窗口后台桥或无头发布引擎，并完成飞书与发布账号授权；桌面包内置 Node.js 与最小公共桥客户端 `workbench-bridge-client.mjs`。

## 运行入口（优先使用随包 Node.js）

macOS 示例：

```bash
WORKBENCH_APP="/Applications/工作台.app"
NODE_BIN="$WORKBENCH_APP/Contents/Resources/bundled-node/bin/node"
PUBLISH_CLI="$WORKBENCH_APP/Contents/Resources/agent-skills/workbench-publish/scripts/workbench-publish.mjs"
```

Windows PowerShell 示例：

```powershell
$WORKBENCH_DIR = "$env:LOCALAPPDATA\Programs\ContentWorkbench"
$NODE_BIN = "$WORKBENCH_DIR\resources\bundled-node\bin\node.exe"
$PUBLISH_CLI = "$WORKBENCH_DIR\resources\agent-skills\workbench-publish\scripts\workbench-publish.mjs"
```

## 只读连通检查（前置 `doctor` 验 PID 与环境）

桌面工作台或 `workbench-desktop --headless-bridge`（自动发现默认 `appData`，无需传 `--app-data`）：

```bash
"$NODE_BIN" "$PUBLISH_CLI" doctor
"$NODE_BIN" "$PUBLISH_CLI" accounts
```

无头引擎 `workbench-publish-server --data-dir <数据目录> --bridge-only --bridge-channel production`（握手文件位于 `<数据目录>/app-data/bridge/production.json`，须显式传入 `--app-data <数据目录>/app-data`）：

```bash
"$NODE_BIN" "$PUBLISH_CLI" doctor --app-data <数据目录>/app-data
"$NODE_BIN" "$PUBLISH_CLI" accounts --app-data <数据目录>/app-data
```

`doctor` 自动核验握手文件权限、服务端 `pid` 存活与 `context` 连通；若检测到异常退出残留握手文件（PID 已不存在），先重启桌面工作台或无头服务后再执行。返回已授权账号列表即表示通道正常。

## 标准上传与建档流程

1. **查询账号、既有记录与可挂商品卡**：
   - `"$NODE_BIN" "$PUBLISH_CLI" accounts`
   - `"$NODE_BIN" "$PUBLISH_CLI" records --input <查询条件.json>`
   - `"$NODE_BIN" "$PUBLISH_CLI" product-cards --input <账号条件.json>`
2. **登记目录、扫描素材或上传本地文件**：
   - 引用已有素材目录：`"$NODE_BIN" "$PUBLISH_CLI" register-source --input <目录参数.json>` 后执行 `"$NODE_BIN" "$PUBLISH_CLI" scan`；
   - 流式上传本地素材（单文件不超过 `20 MB`）：依次执行 `upload-start`、`upload-file`、`upload-complete` 与 `scan`。
3. **排期校验与生成预览（写飞书前必经）**：
   - `"$NODE_BIN" "$PUBLISH_CLI" validate --input <校验参数.json>`
   - `"$NODE_BIN" "$PUBLISH_CLI" preview --input <预览参数.json>`
   - 将预览返回的账号、标题、正文、发布时间与挂车商品卡完整核对后再继续。
4. **确认后提交建档并回读原任务**：
   - `"$NODE_BIN" "$PUBLISH_CLI" confirm --preview-id <previewId> --confirm`
   - `"$NODE_BIN" "$PUBLISH_CLI" job --job-id <jobId>` 与 `records` 回读核验写入结果。
5. **查看全部子命令**：
   - `"$NODE_BIN" "$PUBLISH_CLI" --help`

## 安全边界与稳定调用规范

1. **前置 `doctor` 验 PID 与环境**：执行任何写操作前先调用 `doctor` 与 `accounts` 校验回环桥进程存活与账号授权状态。
2. **参数白名单校验**：所有命令仅接受注册字段，单文件流式上传不超过 `20 MB`，非法字段由本机桥直接拦截。
3. **预览摘要确认闭环**：写飞书前必经 `validate` 与 `preview`，完整核对账号、标题、正文、发布时间与挂车商品卡后，方可沿用原 `previewId` 执行 `confirm --confirm`。
4. **超时先回读原任务防重发**：确认建档若遇超时或结果未知，必须先用原 `job --job-id <jobId>` 与 `records` 回读飞书状态，严禁新建第二份预览重复提交。
5. **无头与桌面协同**：`workbench-publish-server --data-dir <目录> --bridge-only` 负责零 Tauri 云端调度与只读查询（`context`、`status`、`accounts`、`records`、`product-cards`）；完整素材流式上传建档与笔记制作可连接零窗口 `workbench-desktop --headless-bridge` 或桌面工作台。
6. **职责边界清晰**：本技能仅负责素材登记与排期建档；非发布主机默认关闭直接发布写操作，到点发布由发布主机统一调度。
