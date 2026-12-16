---
name: workbench-publish
description: "业务工作台笔记上传与排期建档 CLI Skill：复用正在运行的 macOS 工作台完成发布账号查询、素材扫描上传、排期校验预览、确认建档与原任务回读，不触碰密钥也不越权发布。"
---

# 工作台笔记上传与排期建档（workbench-publish）

本技能通过工作台受控本机通道调用「发布管理」建档接口，负责素材校验、预览、排期写入飞书与原任务核对，**绝不绕过工作台发布主机防重发闸门**。

## 适用环境与前置条件

- **平台**：当前支持 macOS 正式版 `工作台.app`（通过本机受控 Unix Socket 连接运行中的工作台）。
- **前置**：先启动 `工作台.app`，并在「设置 → 外部连接／发布账号」完成飞书与蚁小二账号授权；无需外部安装 Node.js。

## 运行入口（优先使用随包 Node）

```bash
WORKBENCH_APP="/Applications/工作台.app"
NODE_BIN="$WORKBENCH_APP/Contents/Resources/wechat-runtime/bin/node"
PUBLISH_CLI="$WORKBENCH_APP/Contents/Resources/agent-skills/workbench-publish/scripts/workbench-publish.mjs"
```

## 10 秒只读验通（安装后必跑）

```bash
"$NODE_BIN" "$PUBLISH_CLI" accounts
```

返回已授权账号列表即表示通道畅通；若提示连接失败，请确认 `工作台.app` 已运行。

## 标准上传与建档流程

1. **查询账号、既有记录与可挂商品卡**：
   - `"$NODE_BIN" "$PUBLISH_CLI" accounts`
   - `"$NODE_BIN" "$PUBLISH_CLI" records --input <查询条件.json>`
   - `"$NODE_BIN" "$PUBLISH_CLI" product-cards --input <账号条件.json>`
2. **登记目录、扫描素材并上传**：
   - 优先使用已有素材目录（`sources` → `scan`），或通过 `upload-session` → `upload-file` → `upload-complete` 流式上传本地成品。
3. **排期校验与生成预览（写飞书前必经）**：
   - `"$NODE_BIN" "$PUBLISH_CLI" validate --input <校验参数.json>`
   - `"$NODE_BIN" "$PUBLISH_CLI" preview --input <预览参数.json>`
   - 将预览返回的账号、标题、正文、发布时间、挂车商品卡完整展示给用户确认。
4. **用户确认后提交建档并回读原任务**：
   - `"$NODE_BIN" "$PUBLISH_CLI" confirm --input <确认参数.json> --confirm`
   - `"$NODE_BIN" "$PUBLISH_CLI" job --id <jobId>` 与 `records` 回读确认落库。
5. **查看全部子命令**：
   - `"$NODE_BIN" "$PUBLISH_CLI" --help`

## 安全边界与执行纪律

- 未经用户当面确认预览内容，严禁执行 `confirm --confirm`。
- 确认超时或结果未知时，必须先查原 `jobId` 与飞书 `records`，严禁新建第二份预览重复提交。
- 本技能仅负责上传与排期建档；非发布主机桌面端始终默认停用直接发布写操作，实际到点发布由发布主机统一调度。
