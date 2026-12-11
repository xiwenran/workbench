---
name: baidu-netdisk
description: "百度网盘文件上传、批次续传、到账核对、目录搜索、分享及飞书登记。用户要求上传本地文件或目录到百度网盘、恢复旧批次、补传缺件或准备发货链接时使用。"
---

# 百度网盘 Skill

## 工作台会话入口

按当前会话实际连接的百度网盘工具处理上传、查询和分享。在工作台会话中有 `tuyan_product` 时，先调用 `operation="workspace", arguments={}` 核对当前项目。凭据由连接器保管。

- 账号、目录、文件和搜索使用 `operation="mcp_call"`，参数为 `{tool:"user_info"或其他已登记工具名, arguments:{具体工具参数}}`。先读取实际账号与文件信息，再按用户授权范围操作。
- 用户明确源文件或目录、网盘账号和目标目录后，使用 `operation="netdisk_upload"`。单文件用 `mode="chat"`；完整目录用 `mode="chatDirectory"`。传入授权文本对应的 `sourcePath`、`remoteDirectory` 和 `expectedAccountId`，目标使用用户指定的完整网盘路径。参数与授权匹配以当前工具的约定为准。
- 创建分享使用 `operation="mcp_call"`，参数为 `{tool:"file_sharelink_set",arguments:{官方分享参数},confirmed:true}`。分享链接统一规范化为带自动填充提取码的标准短链 `https://pan.baidu.com/s/1<surl>?pwd=<提取码>`，同时提取码独立保存；得到 `status="unknown"` 时先回查，不重复创建。
- 查询连接可用 `operation="check_connection", arguments={target:"mcp"}`。上传授权与账号查询分别核对。连接或响应核验失败时，报告工具实际返回和仍待确认的事项。
- **本机终端 Agent／批处理脚本受控命令行入口（无需工作台对话上下文）**：在 Antigravity CLI、Codex 终端或固定批处理脚本中，可直接调用已安装的正式版工作台命令行接口，复用工作台全盘网盘授权槽且不暴露明文凭据：
  - 分片上传单文件（自动逐级建目录）：`/Applications/工作台.app/Contents/MacOS/workbench-desktop --netdisk-upload ~/.config/content-workbench <本地文件> <网盘目标目录> [预期账号ID]`
  - 官方网盘 MCP 桥接（JSON-RPC over stdio，支持 `user_info` / `file_list` / `file_keyword_search` / `file_sharelink_set`）：`/Applications/工作台.app/Contents/MacOS/workbench-desktop --mcp-baidu-netdisk ~/.config/content-workbench`

没有工作台工具时，按下面的独立包流程连接本人官方MCP。任何环境都不读取其他客户端的私人配置或凭据文件。

## 触发条件

用户要求上传、续传、核对到账、查询网盘账号或容量、列目录、核对文件身份、按关键词搜索、分享资料或登记分享时使用。纯商品改价、换图片、改规格名称继续使用商品流程并沿用已有分享。

## 流程

### 连接与读取

- **触发**：第一次连接或目标账号、目录改变。
- **硬底线**：使用百度官方 MCP；授权凭据由用户在本机配置，客户端登录不能替代接口授权。核对账号、对象 ID、完整路径及对象类型。
- **细则**：见 [references/connection.md](references/connection.md)「首次配置」节。同事配置自己的官方授权和本机工作目录；按工具能力发现连接，不复制他人的配置、账号或目录 ID。

### 上传续传与到账核对

- **触发**：批次续传、提交结果未知、目标目录重叠或部分缺件。工作台通过原 `batchId` 调 `chatStatus`。继续监控正在运行的批次；结果未知时带原 `batchId` 和 `manifestSha256` 调 `chatRecover` 只读回查，结束后检查回执与目标目录。
- **执行**：用网盘最新回读判断每项状态。账号、完整路径、文件名和字节数匹配时记为已到账，有内容校验值时一并核对。用原批次 `chatDirectory` 续接可恢复的批次。只补已确认缺失的文件；同名内容冲突、远端查询失败或仍有提交在运行时，先查清对应文件。可独立核验、范围确定的其他文件继续处理。
- **备用入口**：旧批次仍拦截时，复用已有的同账号、同源文件和同目标授权。在当前环境有已连接的百度网盘客户端或网页时，先核对账号与目标目录，再只补已确认缺件。前台控制或网页连接由对应工具的授权要求决定。
- **验收**：提交后逐项回读目标目录，核对账号、完整路径、名称和字节数，并记录可获得的网盘对象编号。工作台「待核对」与远端到账分别记录；内容校验值缺失时说明验收依据。原批次回执保留供后续对账。

### 分享与登记

- **触发**：对象身份已核对，确需新分享。
- **硬底线**：默认提取码 `6666`、`period=0`，沿用本流程永久分享约定；接口已成功返回 `0`，Tools 文档未解释其含义。创建结果未知先核对登记与断点，不重复创建。
- **细则**：见 [references/connection.md](references/connection.md)「批处理与结果交接」节。先 `batch_plan` 冻结清单，再核对同一 run、SHA、账号和对象执行 `batch_execute`。同账号指定一台执行机；目录读取与分享共用默认总并发4，这是本地策略，非官方额度。成功后只恢复登记。

### 交给商品流程

- **触发**：分享已创建、参数核实并登记。
- **硬底线**：用账号 ID、网盘对象 ID、商品记录 ID、规格记录 ID 对应；同名不代表同一份资料。只有用户授权修改发货信息时才替换商品发货链接。
- **细则**：见 [references/connection.md](references/connection.md)「交给商品流程」节。标准自动填充短链（`https://pan.baidu.com/s/1<surl>?pwd=<提取码>`）与实际提取码独立字段同时保存；关联规格时包含冻结的 `expected_sku_name`。发货说明模板到实际上传时确认。

## 已知边界

这是项目封装，底层使用百度官方 MCP，不是百度发布的原版 Skill。`baidu-drive` 使用另一应用授权，不能据其目录行为判断当前 MCP 权限。

现有官方 MCP 路径已实测查询和分享，新增本地批工具已做离线与STDIO验证，尚未用同事环境实测。已有分享实时有效性查询、Windows 实机、自动刷新授权未实现。一个账号只由指定一台机器的同一MCP进程执行分享，本地锁不覆盖其他机器或独立进程。分享前确认对象及外部分享范围，不扩大到相邻目录。本包是基于官方 MCP 的项目封装，不是百度官方原版 Skill。
