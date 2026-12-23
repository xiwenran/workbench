---
name: baidu-netdisk
description: "百度网盘文件上传、批次续传、到账核对、目录搜索、分享及飞书登记。适用于上传本地文件或目录到百度网盘、恢复旧批次、补传缺件或准备发货链接。"
---

# 百度网盘（baidu-netdisk）

## 工作台受控入口

- **本机终端 Agent 与批处理受控命令入口**：在终端或批处理脚本中调用正式版工作台命令行接口，复用工作台网盘授权且不暴露明文凭据：
  - macOS 分片上传单文件（自动逐级建目录）：`/Applications/工作台.app/Contents/MacOS/workbench-desktop --netdisk-upload ~/.config/content-workbench <本地文件> <网盘目标目录> [预期账号 ID]`
  - macOS 官方网盘 MCP 桥接（JSON-RPC over stdio，支持 `user_info`、`file_list`、`file_keyword_search`、`file_sharelink_set`）：`/Applications/工作台.app/Contents/MacOS/workbench-desktop --mcp-baidu-netdisk ~/.config/content-workbench`
  - Windows 分片上传单文件：`%LOCALAPPDATA%\Programs\ContentWorkbench\workbench-desktop.exe --netdisk-upload %APPDATA%\content-workbench <本地文件> <网盘目标目录> [预期账号 ID]`
  - Windows 官方网盘 MCP 桥接：`%LOCALAPPDATA%\Programs\ContentWorkbench\workbench-desktop.exe --mcp-baidu-netdisk %APPDATA%\content-workbench`

未连接工作台工具时，按独立包流程连接百度官方 MCP。任何环境都不读取其他客户端的私有配置或凭据文件。

## 适用范围

适用于上传、续传、核对到账、查询网盘账号或容量、列目录、核对文件身份、按关键词搜索、创建分享链接或登记分享。纯商品改价、换图片、改规格名称继续使用商品流程并沿用已有分享。

## 操作流程

### 连接与读取

- **触发条件**：首次连接或目标账号、目录变更。
- **执行约束**：使用百度官方 MCP；授权凭据由操作人员在本机配置，客户端登录不能替代接口授权。核对账号、对象 ID、完整路径与对象类型。
- **详细说明**：见 [references/connection.md](references/connection.md)「首次配置」节。各人独立配置官方授权与本机工作目录，不复制他人的配置、账号或目录 ID。

### 上传续传与到账核对

- **触发条件**：批次续传、提交结果未知、目标目录重叠或部分缺件。
- **执行方式**：以网盘最新回读结果判断每项状态。账号、完整路径、文件名和字节数匹配时记为已到账，存在内容校验值时一并核对。仅补传已确认缺失的文件；同名内容冲突、远端查询失败或仍有提交在运行时，先核实对应文件。
- **验收方式**：提交后逐项回读目标目录，核对账号、完整路径、名称与字节数，并记录可获取的网盘对象编号。原批次回执保留供后续对账。

### 分享与登记

- **触发条件**：对象身份已核对，确需创建新分享。
- **执行约束**：默认提取码 `6666`、`period=0`，沿用永久分享约定。创建结果未知时先核对登记与断点，不重复创建。分享链接规范化为带自动填充提取码的短链 `https://pan.baidu.com/s/1<surl>?pwd=<提取码>`，提取码独立保存。
- **详细说明**：见 [references/connection.md](references/connection.md)「批处理与结果交接」节。先通过 `batch_plan` 冻结清单，再核对同一 `run`、摘要、账号和对象执行 `batch_execute`。同账号指定一台执行机；目录读取与分享共用默认总并发 4。

### 交接给商品流程

- **触发条件**：分享已创建、参数已核实并完成登记。
- **执行约束**：使用账号 ID、网盘对象 ID、商品记录 ID、规格记录 ID 一一对应；同名不代表同一份资料。仅在明确变更发货信息时替换商品发货链接。
- **详细说明**：见 [references/connection.md](references/connection.md)「交给商品流程」节。

## 能力边界

本包是基于百度官方 MCP 的项目封装，并非百度官方原版 Skill。`baidu-drive` 使用另一应用授权，不能据其目录行为判断当前 MCP 权限。同账号应由指定一台机器的同一 MCP 进程执行分享，本地锁不覆盖其他机器或独立进程。分享前须核对对象及外部分享范围，不扩大到相邻目录。
