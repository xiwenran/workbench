# 接入与使用

## 首次配置

显示名为「百度网盘 Skill」，规范名为 `baidu-netdisk`。本包封装官方 MCP，开放账号、容量、文件列举、元数据、关键词搜索、单条分享和两个批任务工具；其他能力按需要再接入。

同事需要在自己的客户端配置自己的官方授权。已有官方 MCP 的查询、单条分享可继续用，按工具能力识别，不依赖某个人的连接器名称。若需要本包的复用连接批处理，推荐配置下列可选本地入口；它和单条工具共用同一进程的授权，无须再给 shell 配置另一份凭据。

1. 将包解压到自己的固定目录，使用 Python 3.10 以上创建包内 `.venv` 并安装 `requirements.txt`。Windows 的 Python 为 `.venv\Scripts\python.exe`，macOS 为 `.venv/bin/python`。
2. 按下文官方个人指南完成自己的账号授权。不要复制其他人的 `config.toml`、Token、账号 ID 或文件夹 ID。
3. 在自己的客户端新增 STDIO MCP，名称可用 `baidu-netdisk`：命令填本机虚拟环境 Python 绝对路径；参数填本包 `scripts/mcp_server.py` 绝对路径。
4. 环境变量 `BAIDU_NETDISK_ACCESS_TOKEN` 在本机填自己的纯 Token，或百度官方 `https://openapi.baidu.com` 成功返回的完整网址；本地进程解析，不回显。`BAIDU_NETDISK_WORK_DIR` 填自己的绝对工作目录；`BAIDU_NETDISK_CONCURRENCY` 可省略，默认4。不要将授权返回网址发到聊天。
5. 保存并重启连接。先调用 `user_info` 确认本人账号，再用 `file_list`、`file_meta` 取得本人资料的目录 ID。工具清单应有五个查询工具、`share_file`、`batch_plan`、`batch_execute`。

本包不读取宿主 MCP 配置或客户端凭据文件，不新建授权网页。Token 到期由本人在自己的 MCP 设置更新并重启，不自动刷新。只有消费团队已有分享记录的同事，不需要继承网盘账号授权；新增分享必须与任务的目标账号一致。

团队同一账号指定一台机器的同一个 MCP 进程执行创建，其他机器使用已登记结果。不同账号分别配置。独立进程或跨机器没有事务锁，不以本地锁保证跨机器去重。

包内终端安装命令：

```bash
python -m venv .venv
# macOS
.venv/bin/python -m pip install -r requirements.txt
# Windows
.venv\Scripts\python.exe -m pip install -r requirements.txt
```

在客户端界面填写自己的路径和两个环境变量即可，不需要复制或编辑他人的全局配置。选择已配置的官方MCP时，先看是否存在本包的 `batch_plan` 和 `batch_execute`；只有五个查询和单条分享工具的连接不具备本包批任务能力。

## 连接与授权

推荐按[百度官方个人 MCP 指南](https://pan.baidu.com/union/doc/mcp-server/操作指南/在-agent-中自定义使用/)授权，无须自行创建应用。使用指南的[官方授权链接](https://openapi.baidu.com/oauth/2.0/authorize?response_type=token&client_id=QHOuRXiepJBMjtk0esLhrPoNlQyYd0mF&redirect_uri=oob&scope=basic,netdisk&qrcode=1)，凭据只在本机填写。服务地址 `https://mcp-pan.baidu.com/sse`。优先使用当前客户端已连接的 MCP；本包不修改全局配置。

`baidu-drive` 使用另一应用授权；其目录行为不能代表当前 MCP 的权限。自建应用遇到 `13998` 时，官方错误码说明为未申请分享权限，不能用更换密钥或反复重试解决。

Python 3.10 以上；独立脚本在本包虚拟环境安装 `requirements.txt`。飞书需要已授权的 `lark-cli`，配置 `identity` 可按表权限选 `user` 或 `bot`。MCP 凭据与 shell 环境不自动共享；独立脚本通过本机进程环境 `BAIDU_NETDISK_ACCESS_TOKEN` 连接，原生 MCP 的 `register` 登记模式不需要百度凭据。不放入分享包、飞书、命令参数或聊天。

```bash
python scripts/netdisk.py doctor
python scripts/netdisk.py schema
python scripts/netdisk.py read --tool user_info
```

目录查询前看实时 schema。`file_list.dir` 要求 URL 编码；元数据路径解码一次再比较；`file_meta.fsids` 使用真正数字数组。列表未完整读取继续分页。未返回 `isdir` 而返回 `category=6` 时，结合目录列表及其内容核对对象类型，再明确传 `verified_object_type`，不单凭名称或分类猜测。

## 执行与复用

仅查询、搜索、独立分享时不需要配置商品表、规格表或飞书，MCP本地对象账即可持久记录。飞书登记只在显式提供 `--registry-config` 时启用：基础配置只需 `base_id`、`share_table`、`state_dir` 与本人 `account_id`；关联商品时再填 `product_table`，关联规格时再填 `sku_table`，模板默认两项留空。

飞书分享表基本字段：文本「分享名称、分享唯一键、网盘账号标识、网盘对象ID、网盘完整路径、分享链接、提取码、请求ID、分享ID、备注」；数字「有效天数」；单选「对象类型」（文件夹／文件）、「分享状态」（创建中／有效／待核验等）；日期「分享创建时间、最近核验时间、到期时间」。商品关联时再增加关联记录字段「关联商品、关联规格」；规格表需「网盘账号标识、网盘对象ID、网盘完整路径、发货分享记录」。已有表可按真实字段结构核对后复用，建表由飞书 Skill 按用户授权执行。

把 `config.example.json` 复制到本机工作目录，填写自己的表 ID、账号 ID、执行机 ID 和断点目录。`doctor` 输出执行机 ID，不含凭据。团队共用登记表，由指定执行机创建。默认 `period_days=0`，沿用本流程永久分享约定；接口已成功返回0，但 Tools 文档未解释其含义，展示永久有效前核对实际分享页。

请求示例：

```json
{
  "object_id": "从接口读取的字符串ID",
  "path": "/从接口读取的完整文件夹路径",
  "password": "6666",
  "period_days": 0,
  "verified_object_type": "文件夹"
}
```

关联规格时再加 `product_record`、`sku_record`、`expected_sku_name`；独立分享不需要这些字段。

原生 MCP 主路径：先核对账号、对象及分享范围，查登记和本地断点，冻结请求；发出前记录待执行状态，提交后未知结果停止重发。官方成功响应立即保存为证据：

```json
{
  "account_id": "已核对的账号ID",
  "object_id": "从接口读取的字符串ID",
  "path": "/从接口读取的完整文件夹路径",
  "object_type": "文件夹",
  "response": {
    "errno": 0,
    "data": {"link": "https://pan.baidu.com/netdisk/share?surl=示例", "period": 0, "pwd": "6666"}
  }
}
```

```bash
python scripts/netdisk.py register --config config.json --request request.json --response response.json
python scripts/netdisk.py register --config config.json --request request.json --response response.json --apply
```

`register` 不连接百度、不创建分享；只校验并登记已经确认成功的响应。身份字段取自分享前只读核对，不从链接反推。登记失败保留完整响应和断点，同命令恢复登记；飞书创建结果未知先回读，不重复登记。以下 `share` 是另配本机环境的独立脚本入口：

```bash
python scripts/netdisk.py share --config config.json --request request.json
python scripts/netdisk.py share --config config.json --request request.json --apply
```

不带 `--apply` 只读计划；创建阶段先登记再调用百度，最后核验提取码和有效天数并回写。分享链接与用户资料不会传到其他服务，只有已授权的飞书登记表收到分享记录。

账号＋对象 ID＋提取码＋有效期构成唯一键。同名文件夹不会合并；已有登记、创建中、结果未知、链接过期均不自动再建。当前未接入分享有效性查询，遇已有记录返回 `existing-requires-verification`；这不是成功复用，也不是失败后可重试的信号。

`created-and-registered` 表示脚本创建并登记成功；`registered-existing-response` 表示已有成功响应登记完成，不代表本次又创建了分享。

## 交给商品流程

百度官方 MCP 返回的 `/netdisk/share?surl=<surl>` 在电脑端和手机端跳转时不会携带提取码，登记与交付时统一规范化为带自动填充参数的标准短链 `https://pan.baidu.com/s/1<surl>?pwd=<提取码>`（已有 `/s/<id>` 链接同步补齐 `?pwd=<提取码>`），并同时独立保存提取码字段。小红书发货链接只填该纯 URL，不拼文件名、Markdown 或提取码话术；提取码同时放入发货说明兜底，说明模板到实际上传前与用户确认。

登记可关联商品和规格并填网盘身份及「发货分享记录」，不改商品发货链接、说明、售价、活动或上下架状态。只改价格、图片或规格名时复用原分享，交给千帆 Skill。

## 当前验证

现有官方个人 MCP 路径已实测分享和登记回读，不代表其他账号或未来权限永久可用。新增批工具做离线行为测试与真实STDIO子进程握手模拟，不以此声称同事真机验收。既有链接实时有效性、Windows 实机未验证；不提供跨机器事务锁或Token自动刷新。

## 批处理与结果交接

当前显示并发4是本地实测策略，官方没有公布分享并发数、QPS、日配额或限制维度。可用本机 `BAIDU_NETDISK_CONCURRENCY` 设置总池；单任务 `concurrency` 限制该任务，仍受进程总池约束。同一MCP进程中查询、目录核对与创建共享总池，不是读取4再加分享4；多个批任务也不能叠成8或12。

每批使用独立 `run_id`，先 `batch_plan(manifest, run_id)` 冻结清单并返回 SHA256。它不创建分享，也不连接飞书。核对目标账号、全部对象、参数及分享范围后，使用同一清单、run_id、SHA，调用 `batch_execute(..., apply=true)`。未明确执行时保持 `apply=false`。同一批只连接一次官方MCP、读取一次实时工具结构并核对一次账号；每对象核对元数据与必要目录内容。空目录且类型不明时报告，不猜测。

manifest 示例（所有身份使用本轮只读核对结果）：

```json
{
  "account_id": "本人账号ID",
  "concurrency": 4,
  "password": "6666",
  "period_days": 0,
  "items": [{
    "task_id": "唯一任务标识",
    "object_id": "本人目标目录数字ID",
    "path": "/实际核对的完整目录",
    "object_type": "文件夹"
  }]
}
```

商品任务可在每项增加 `product_record`、`sku_record`、`expected_sku_name`。同一对象的重复任务共用结果；不同run也使用工作目录内同一账号对象账。改参数或对象身份冲突时停止，不把它当成创建新链接的指令。创建前持久标记attempt，成功立即保存完整原始响应；断线、超时或非明确响应记未知，不自动重发。

服务明确返回 `20012` 或 `429` 才按限流处理，进程总池降到1；如果服务给出有效 `retry_after` 按它等待。本包不会捏造等待秒数，也不把审批超时、转存错误或未知创建当限流。明确失败保留状态，用户决定后再执行；不会自动重试创建。恢复到较高并发需本人重启连接并确认服务状态。

MCP创建结果与工作目录 `runs/<run_id>/results.json` 使用相同合同：

```json
{
  "version": 1,
  "run_id": "批次标识",
  "account_id": "账号ID",
  "manifest_sha256": "冻结任务SHA256",
  "results": [{
    "task_id": "唯一任务标识",
    "account_id": "账号ID",
    "object_id": "目录ID",
    "path": "/完整路径",
    "object_type": "文件夹",
    "password": "6666",
    "period_days": 0,
    "status": "success",
    "link": "https://pan.baidu.com/s/1示例?pwd=6666",
    "response": {"errno": 0, "data": {"link": "https://pan.baidu.com/netdisk/share?surl=示例", "pwd": "6666", "period": 0}}
  }]
}
```

顶层 `link` 为规范化后的自动填充标准短链（用于交付与登记），`response` 保留百度官方原始回执用于回查溯源。`success` 仅表示有官方成功响应，不表示飞书已登记；`created=true` 表示本次确实新建分享，历史账复用与仅登记恢复为 `false`。`registered` 表示登记回读成功，并含 `registration.record_id`；`registration-pending` 保留成功响应等待恢复登记。`unknown`、`blocked`、`conflict`、`rate-limited`、`failed`、`not-shared` 都不能作为商品可交付链接。`existing-requires-verification` 表示已有登记，需核验而非重建。没有明确非零业务错误码的失败响应按结果未知处理，不据此自动重发。

本地MCP批工具只产出交接，不写飞书。登记端只需自己的飞书表访问权限，不需要百度Token；按账号、对象、商品和规格归属核对，然后用本包一次导入整批：

```bash
python scripts/batch.py --manifest 工作目录/runs/批次/manifest.json --run-dir 工作目录/runs/批次 --registry-config 本机飞书配置.json --register-only --expected-manifest-sha256 已确认SHA256 --apply
```

`--register-only` 永不连接百度或创建分享，缺失成功响应只返回 `not-shared`。它按整批各表一次结构检查、预读全部归属与冲突；每条分享完整字段只写一次，独立记录最多2路，统一读取新记录ID；再以最多2路写规格身份关联，最后两表统一核验。列表读取不并发，每次写入前保存断点；成功记录重跑不重复写，创建未知先回读，仍无记录就停止。商品 Skill 等待 `registered` 后，批量读取飞书已有绑定消费，不重新生成分享。完整 URL 和实际提取码仍分开保存。

本地MCP的 `batch_plan` 返回 `run_directory`、`manifest_file`；`batch_execute` 返回 `run_directory`、`results_file`。后续脚本直接使用运行回执中的本机路径接力，避免重新手抄JSON或读取宿主配置。这些动态路径不放入分享包。

JSON文件和CLI输出按UTF-8处理；Windows保持原本PATH并寻找本机 `lark-cli`，不加入macOS路径。Windows实际安装的 `.cmd` 入口仍需真机验证，不以模拟测试代替兼容性验收。

高级独立脚本路径：只在用户主动选择时使用，需在该进程自行配置自己的百度授权环境；不会读取客户端MCP配置。先运行无 `--apply` 的 `scripts/batch.py --manifest ... --run-dir ...` 只读核对并冻结，再携带输出SHA运行同命令加 `--expected-manifest-sha256 ... --apply`。原生MCP环境不会自动被此脚本继承。可选 `--registry-config` 开启飞书去重预读与登记；未提供时仅核对本机对象账，不能判断其他执行机或旧表中未导入的历史分享，因此保持单一执行机与完整账本。
