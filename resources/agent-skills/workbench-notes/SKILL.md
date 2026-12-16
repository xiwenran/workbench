---
name: workbench-notes
description: "业务工作台笔记制作与融景合成 CLI Skill：复用正在运行的 macOS 工作台完成 PPT/Word 导图、实拍大屏合成、拼图、双页封面与翻页预览视频导出，无需额外安装 Node。"
---

# 工作台笔记制作（workbench-notes）

本技能通过工作台受控本机通道调用「图文合成／融景」引擎，所有脚本与 Node 运行时均随 `工作台.app` 打包内置。

## 适用环境与前置条件

- **平台**：当前支持 macOS 正式版 `工作台.app`（通过本机受控 Unix Socket 连接运行中的工作台）。
- **前置**：先启动 `工作台.app` 并完成「项目管理」初始化；无需外部安装 Node.js。

## 运行入口（优先使用随包 Node）

```bash
WORKBENCH_APP="/Applications/工作台.app"
NODE_BIN="$WORKBENCH_APP/Contents/Resources/wechat-runtime/bin/node"
NOTES_CLI="$WORKBENCH_APP/Contents/Resources/agent-skills/workbench-notes/scripts/workbench-notes.mjs"
```

## 10 秒只读验通（安装后必跑）

```bash
"$NODE_BIN" "$NOTES_CLI" context
"$NODE_BIN" "$NOTES_CLI" backends
```

返回 `ok: true` 且列出当前融景项目与导出后端，即表示通道正常。

## 常用能力与命令

1. **查看可用模板、拼图模板与配乐库**：
   - `"$NODE_BIN" "$NOTES_CLI" templates`
   - `"$NODE_BIN" "$NOTES_CLI" collage-templates`
   - `"$NODE_BIN" "$NOTES_CLI" music`
2. **导入素材（单文件或整目录）**：
   - 导入图片：`"$NODE_BIN" "$NOTES_CLI" source --file <图片路径>`
   - 导入 PPT/Word/视频/音频：`"$NODE_BIN" "$NOTES_CLI" asset --file <文件路径> --kind office|video|audio`
   - 批量导入目录：`"$NODE_BIN" "$NOTES_CLI" import-dir --directory <目录> --kind image|office|video|audio`
3. **执行合成、导出成品与等待完成**：
   - 批量合成：`"$NODE_BIN" "$NOTES_CLI" batch --input <分组参数.json> --output <已存在的成品目录>`
   - 单项操作（`office` / `collage` / `dewatermark` / `video` / `page-video` / `ai-background`）：`"$NODE_BIN" "$NOTES_CLI" operation --input <任务参数.json> --output <已存在的成品目录>`
   - 一键翻页视频：`"$NODE_BIN" "$NOTES_CLI" page-video --directory <图片目录> --template <模板key> --output <成品目录>`
   - 等待与导出：`"$NODE_BIN" "$NOTES_CLI" wait --id <jobId> --timeout 300` → `"$NODE_BIN" "$NOTES_CLI" export --id <jobId> --output <成品目录>`
4. **查看完整命令与参数说明**：
   - `"$NODE_BIN" "$NOTES_CLI" --help`

## 安全边界与执行纪律

- 默认连接正式通道（`--channel production`），不读取界面临时选区，不删除模板或清理缓存。
- 修改共享模板或常用文字需显式加 `--confirm`，并先向用户确认。
- 任务创建后若响应超时，先用 `history` / `job --id <jobId>` 回查，不盲目重传；成品导出后交由 `workbench-publish` 建档排期，本技能不直接触发平台发布。
