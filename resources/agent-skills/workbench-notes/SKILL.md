---
name: workbench-notes
description: "业务工作台笔记制作 CLI Skill：通过本机 127.0.0.1 受控通道调用运行中的工作台，完成 PPT 与 Word 导图、实拍背景合成、拼图、双页封面与翻页预览视频导出，无需额外安装 Node.js。"
---

# 工作台笔记制作（workbench-notes）

本技能通过工作台受控本机回环通道调用「笔记制作」引擎，脚本与 Node.js 运行时均随桌面应用安装包内置。

## 适用环境与前置条件

- **平台**：支持 macOS 与 Windows 桌面端正式版工作台（通过 `127.0.0.1` 回环接口与握手文件 `{app_data}/bridge/{channel}.json` 连接运行中的工作台）。
- **前置**：先启动工作台并完成「项目管理」初始化；无需在系统外部额外安装 Node.js。

## 运行入口（优先使用随包 Node.js）

macOS 示例：

```bash
WORKBENCH_APP="/Applications/工作台.app"
NODE_BIN="$WORKBENCH_APP/Contents/Resources/bundled-node/bin/node"
NOTES_CLI="$WORKBENCH_APP/Contents/Resources/agent-skills/workbench-notes/scripts/workbench-notes.mjs"
```

Windows PowerShell 示例：

```powershell
$WORKBENCH_DIR = "$env:LOCALAPPDATA\Programs\ContentWorkbench"
$NODE_BIN = "$WORKBENCH_DIR\resources\bundled-node\bin\node.exe"
$NOTES_CLI = "$WORKBENCH_DIR\resources\agent-skills\workbench-notes\scripts\workbench-notes.mjs"
```

## 只读连通检查

```bash
"$NODE_BIN" "$NOTES_CLI" context
"$NODE_BIN" "$NOTES_CLI" backends
```

返回结果包含当前项目与导出后端列表，即表示本机通道正常。

## 常用能力与命令

1. **查询模板、拼图模板与配乐库**：
   - `"$NODE_BIN" "$NOTES_CLI" templates`
   - `"$NODE_BIN" "$NOTES_CLI" collage-templates`
   - `"$NODE_BIN" "$NOTES_CLI" music`
2. **导入素材（单文件或目录）**：
   - 导入图片：`"$NODE_BIN" "$NOTES_CLI" source --file <图片路径>`
   - 导入资料、视频或音频：`"$NODE_BIN" "$NOTES_CLI" asset --file <文件路径> --kind office|video|audio`
   - 批量导入目录（资料目录须指定 `--type ppt|word`）：`"$NODE_BIN" "$NOTES_CLI" import-dir --directory <目录> --kind office --type ppt`
3. **执行合成、等待与导出**：
   - 批量合成：`"$NODE_BIN" "$NOTES_CLI" batch --input <分组参数.json> --output <已存在的成品目录>`
   - 单项操作（`office` / `collage` / `dewatermark` / `video` / `page-video`）：`"$NODE_BIN" "$NOTES_CLI" operation --input <任务参数.json> --output <已存在的成品目录>`
   - 一键翻页视频：`"$NODE_BIN" "$NOTES_CLI" page-video --directory <图片目录> --template <模板 key> --output <成品目录>`
   - 等待与导出：`"$NODE_BIN" "$NOTES_CLI" wait --id <jobId> --timeout 300` -> `"$NODE_BIN" "$NOTES_CLI" export --id <jobId> --output <成品目录>`
4. **查看完整命令与参数说明**：
   - `"$NODE_BIN" "$NOTES_CLI" --help`

## 安全边界与执行约束

- 默认连接正式通道（`--channel production`），不读取界面临时选区，不删除模板或清理缓存。
- 修改共享模板或常用文字须显式传入 `--confirm`，并在执行前完成人工核对。
- 任务创建后如响应超时，先用 `history` 或 `job --id <jobId>` 回查，不重复提交；成品导出后交由 `workbench-publish` 建档排期，本技能不直接执行平台发布。
