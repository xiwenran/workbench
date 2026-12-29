---
name: workbench-notes
description: "业务工作台笔记制作 CLI Skill：通过本机 127.0.0.1 受控通道调用运行中的工作台，完成 PPT 与 Word 导图、实拍背景合成、拼图、双页封面与翻页预览视频导出，无需额外安装 Node.js。"
---

# 工作台笔记制作（workbench-notes）

本技能通过工作台受控本机回环通道调用「笔记制作」引擎，脚本与 Node.js 运行时均随桌面应用安装包内置。

## 适用环境与前置条件

- **平台**：支持 macOS 与 Windows 桌面端正式版工作台（通过 `127.0.0.1` 回环接口与握手文件 `{app_data}/bridge/{channel}.json` 连接运行中的工作台）。
- **零窗口后台桥（无 GUI 推荐）**：除打开桌面窗口外，也可直接以后台进程启动无窗口完整后台桥：
  - macOS：`"$WORKBENCH_APP/Contents/MacOS/workbench-desktop" --headless-bridge`
  - Windows：`"$WORKBENCH_DIR\workbench-desktop.exe" --headless-bridge`
  启动后无需打开 GUI 窗口或 WebView，即可完整执行导图、合成、拼图与视频导出。
- **前置**：先启动桌面工作台或 `--headless-bridge` 无窗口后台桥，并完成「项目管理」初始化；无需在系统外部额外安装 Node.js。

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

## 只读连通检查（前置 `doctor` 验 PID 与环境）

若当前未打开桌面工作台，可先以后台进程启动零窗口后台桥（无 GUI 与 WebView）：

```bash
"$WORKBENCH_APP/Contents/MacOS/workbench-desktop" --headless-bridge
```

再执行只读连通检查：

```bash
"$NODE_BIN" "$NOTES_CLI" doctor
"$NODE_BIN" "$NOTES_CLI" context
"$NODE_BIN" "$NOTES_CLI" backends
```

`doctor` 会读取握手文件 `{app_data}/bridge/{channel}.json` 并校验服务端 `pid` 存活与回环连通；若提示残留握手文件（PID 已不存在），先重启桌面工作台或 `--headless-bridge` 无窗口后台桥再重试。返回当前项目与导出后端列表即表示通道正常。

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

## 安全边界与稳定调用规范

1. **前置 `doctor` 验 PID 与环境**：批处理前先执行 `doctor` 与 `backends` 确认回环桥进程存活与原生导出后端就绪。
2. **参数白名单与最小桥客户端**：脚本通过独立的 `workbench-bridge-client.mjs` 连接 `127.0.0.1`，后端严格按子命令字段白名单校验（含 `operation` 的 `video` `assignments`、`asset --kind audio`、`music-import` 与 `bg-prompt`）。
3. **默认正式通道与只读隔离**：默认连接 `--channel production`，不读取界面临时选区，不删除模板或清理缓存。
4. **预览摘要与显式确认闭环**：修改共享模板或常用文字前先核对预览摘要，并显式传入 `--confirm`。
5. **超时先回读原任务防重发**：提交合成或导出若响应超时，先执行 `history` 或 `job --id <jobId>` 回查原任务状态，禁止盲目重复提交。
6. **职责边界清晰**：成品导出后由 `workbench-publish` 建档排期，本技能不直接执行平台发布。
