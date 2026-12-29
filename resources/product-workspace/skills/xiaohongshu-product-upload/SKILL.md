---
name: xiaohongshu-product-upload
description: "小红书千帆商品上传 Skill：支持商品图制作、新建草稿、分项更新、单品特价以及本地资料与飞书对账；复用已核验图片与网盘发货登记，控制同店连续任务并记录脱敏审计日志。不创建网盘分享。"
---

# 小红书商品上传（xiaohongshu-product-upload）

## 单包独立复现与工作台会话入口

本包支持单文件夹零工作台依赖独立复现（需本机比特浏览器与飞书 `lark-cli`）：拷贝本技能目录后，可通过 `uv run python scripts/upload.py doctor`（由同目录 `pyproject.toml` 锁定 `playwright` 与 `Pillow` 版本）或在 Python 3.10+ 虚拟环境安装 `requirements.txt` 后直接运行。

优先使用本包 `scripts/upload.py`、本机飞书 `lark-cli` 与已接入的百度官方网盘 MCP（`workbench_baidu_netdisk`：`user_info`、`get_quota`、`file_list`、`file_meta`、`file_keyword_search`、`file_sharelink_set`）。

- 制作商品图片时查看已选参考与真实资料；缺少出图能力时明确报告缺项，不使用占位图冒充商品设计。规格图由包内脚本合成，保存并核对后再交付。
- 商品上传通过 `scripts/upload.py` 与下述批准流程执行。先运行 `python3 scripts/upload.py doctor` 检查本机 Python、Playwright、Pillow 与运行模块完整性；涉及飞书多维表读写的命令另需核验 `lark-cli` 授权。
- **批量对账与同步（可选）**：当前项目已配置本地资料目录与飞书商品表时，先以只读方式核对缺失商品与网盘发货链接，确认类目、数量与默认单价后再分批执行。

## 连接与任务范围

- **触发条件**：首次使用，或切换店铺、商品、规格与工作目录。
- **执行约束**：使用本机飞书授权、比特店铺档案与百度 MCP 配置（比特浏览器本地接口默认端口为 `54345`，若客户端配置不同则按实际端口填写）。MCP 连通不代表千帆店铺已登录。运行数据与配置存放在显式 `--workdir`，包内仅保留程序与通用模板。
- **详细说明**：见 [references/usage.md](references/usage.md)「首次连接」与「本地配置」节，执行 `python3 scripts/upload.py doctor` 完成静态检查。

## 准备与核对

- **触发条件**：新建、改价、换图、改规格名、新增规格、修改发货或单品特价。
- **执行约束**：以飞书记录 ID 和平台 SKU ID 对应业务身份，名称仅作界面定位。仅发货相关操作读取分享登记；纯价格、图片、名称操作保留原发货内容。分享表批量读取后冻结缓存，按每条 SKU 校验账号、对象、路径与归属，缺失或冲突时明确报错。
- **发货格式**：完整 URL 原样使用，链接字段仅填纯 URL，独立提取码填入模板「提取码：{extraction_code}。打开商品提供的百度网盘链接，输入提取码即可获取资料。」默认提取码 `6666`、有效期 `0` 的分享由 `baidu-netdisk` 创建。
- **详细说明**：见 [references/usage.md](references/usage.md)「百度结果交接」与「字段与身份」节。

## 商品图文制作

- **触发条件**：新建商品需要准备图片、已有素材缺失，或需要制作、更换商品主图、详情图、规格图。纯改价、发货或名称任务沿用原图。
- **执行约束**：商品主图、详情页与规格图以同一商品和真实规格为准。规格图采用固定底图、对应资料真实首页与脚本文字合成。图片制作不代替平台图片变更授权，上传仍按主图批准与分项流程执行。
- **详细说明**：见 [references/product-images.md](references/product-images.md)。店铺固定配色、是否跳过规格图（`--no-spec-images`，`sku` 子命令同时兼容 `--without-spec-images`）以及网盘目录映射以本机项目配置为准。

## 主图操作与批准

- **触发条件**：本轮明确包含主图修改。纯价格、发货或详情图操作沿用各自分项流程，不要求主图批准。
- **执行约束**：明确选择 `replace_cover`、`append` 或 `replace_all`。计划生成候选批准记录，人工确认后衔接为独立批准记录，应用时显式绑定。主图素材变化会使旧批准失效；`append` 与 `replace_cover` 通过 `--main-change` 绑定同步回执，避免重复合并。
- **详细说明**：见 [references/usage.md](references/usage.md)「主图操作与批准」节。

## 执行与回读

- **触发条件**：输入完整、差异计划已核对且确认执行修改。
- **执行约束**：同一店铺的编辑与提交串行，一轮一个受控标签页；支持 macOS / Linux（`fcntl.flock`）与 Windows（`msvcrt.locking`）本机同店锁。飞书独立记录写入最多两路，列表读取和每批统一回读保持串行。提交结果未知时先查后台和断点，不重复提交。
- **状态报告**：只修改明确分项，区分填写、草稿保存、审核提交与上架，以平台实际回读为准。遇到安全验证、短信、扫码或滑块弹窗时自动切前台暂停等待人工处理，禁止绕过验证；未知弹窗保存证据并保留现场页面，返回待核对状态。
- **详细说明**：见 [references/usage.md](references/usage.md)「命令入口」节。

## 复用、连续任务与审计

- 多店新增规格使用 `python3 scripts/upload.py batch`：先 `--phase plan` 冻结本地清单，再 `--phase run --apply` 串行执行。`status` 仅展示本地状态，`recover` 沿原任务只读核验。
- 远端步骤统一通过 `scripts/upload.py` 执行（`create`、`update`、`sku`、`promotion`、`prepare-main-change`、`control-status`、`acknowledge-stop`、`batch`、`doctor`）。千帆连续预算累计实际远端步骤时长，达到预算、遇到平台验证或结果未知时停止新步骤并保留断点。
- 审计日志记录时间、耗时、复用依据、等待与停止原因；完整分享链接、提取码、登录凭据与原始网络异常不进入审计。恢复默认只读，显式 `--apply --writeback` 仅允许补写已核验的「处理结果」。

## 能力边界

包内含独立运行代码，需安装本机 Python 3.10+、Playwright 与 Pillow 依赖，并配置本机账号。新建支持保存草稿（`--save-draft`）及明确授权后提交审核（`--submit`）；已有正式商品更新支持明确提交审核。本包不读取百度 Token、不注册或修改 MCP、不调用分享创建接口，也不提供跨机器锁。
