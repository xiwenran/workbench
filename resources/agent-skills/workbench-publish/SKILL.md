---
name: workbench-publish
description: "业务工作台笔记上传与排期建档 CLI Skill：通过本机 127.0.0.1 受控通道调用运行中的工作台，完成发布账号查询、素材登记与上传、排期校验预览、确认建档与原任务回读，不触碰密钥也不越权发布。"
---

# 工作台笔记上传与排期建档（workbench-publish）

本技能通过工作台受控本机回环通道调用「发布管理」建档接口，负责素材校验、预览、排期写入飞书与原任务核对，不绕过工作台发布主机的防重发控制。

## 适用环境与前置条件

- **平台**：支持 macOS 与 Windows 桌面端正式版工作台（通过 `127.0.0.1` 回环接口与握手文件 `{app_data}/bridge/{channel}.json` 连接运行中的工作台）。
- **前置**：先启动工作台，并在「设置 -> 外部连接」完成飞书与发布账号授权；无需在系统外部额外安装 Node.js。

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

## 只读连通检查

```bash
"$NODE_BIN" "$PUBLISH_CLI" accounts
```

返回已授权账号列表即表示通道正常；若提示连接失败，先确认桌面工作台处于运行状态。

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

## 安全边界与执行约束

- 未经人工确认预览内容，不得执行 `confirm --confirm`。
- 确认超时或结果未知时，必须先查原 `jobId` 与飞书 `records`，不得新建第二份预览重复提交。
- 本技能仅负责上传与排期建档；非发布主机桌面端默认关闭直接发布写操作，到点发布由发布主机统一调度。
