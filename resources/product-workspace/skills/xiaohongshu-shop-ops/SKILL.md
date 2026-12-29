---
name: xiaohongshu-shop-ops
description: "小红书千帆店铺运营与数据导出 Skill（随工作台分发）：通过本机比特浏览器受控执行千帆订单导出、千帆数据三模块拉取以及店铺商品分类装修。"
---

# 小红书千帆店铺运营（xiaohongshu-shop-ops）

本包支持单包独立复现（零工作台依赖，需本机比特浏览器），亦随工作台分发；包内仅包含通用程序、依赖清单与配置模板，不含个人店铺数据或登录凭据。

## 连接与环境检查

- **单包独立复现**：拷贝本技能目录后，使用 `uv run python scripts/shop_ops.py doctor`（由同目录 `pyproject.toml` 锁定依赖）或在 Python 3.10+ 虚拟环境安装 `requirements.txt` 后执行 `python3 scripts/shop_ops.py doctor`，一次性核验 Python、Playwright、运行模块与本机比特浏览器端口（默认 `127.0.0.1:54345`）连通状态。
- **触发条件**：首次使用、切换设备、排查依赖或核对店铺窗口配置。
- **执行约束**：使用本机比特浏览器本地接口（默认端口 `54345`，若客户端配置不同则按实际端口填写）与店铺窗口，运行产物、配置与日志保存在 Skill 目录外的显式 `--workdir`。同一店铺通过与商品上传包同口径的 `runs/locks/` 跨平台文件锁保持串行互斥；同店有商品上架或特价任务运行时直接停止，避免冲突。
- **数据存放位置**：执行导出前先检查是否已有显式 `--workdir`、归档目录或本地已保存配置；首次使用且尚未确定目录时，先确认订单与千帆数据的本地存放文件夹（默认可设为工作台商品目录下的 `店铺数据/`），不在 Skill 目录中写入个人路径。
- **详细说明**：首次连接与 `店铺窗口.json` 配置方式见 [references/usage.md](references/usage.md)「环境与店铺配置」节，执行 `python3 scripts/shop_ops.py doctor` 检查本机静态依赖，执行 `python3 scripts/shop_ops.py list-windows` 查看已登记窗口。

## 订单导出（`orders-export`）

- **触发条件**：按快捷时间窗或自定义日期导出千帆订单表并按月归档。
- **执行约束**：操作前核对页面右上角 `shop_name` 防止串店；下单时间按千帆完整格式（`YYYY-MM-DD 00:00:00` 至 `YYYY-MM-DD 23:59:59`）填入并回读查询条数确认筛选生效。遇到安全验证、短信、扫码或滑块弹窗时自动暂停等待人工处理，禁止绕过验证。导出完成后执行 `python3 scripts/summarize_shop_data.py --data-dir <数据目录>` 刷新 `digest/latest.json`，工作台「运营数据 -> 店铺数据」看板将展示最新汇总。
- **详细说明**：时间窗参数、异步导出等待与归档规则见 [references/usage.md](references/usage.md)「订单导出命令」节。

## 千帆数据拉取（`datacenter-export`）

- **触发条件**：定期拉取经营总览、单篇笔记成交归因或商品卡与搜索流量分析。
- **执行约束**：仅执行只读页面切换与原表下载，通过左侧导航切换视图；业务接口捕获采用白名单过滤且仅读取可见实数，字段缺失时保留空值，不推算或补造数据。拉取完成后运行 `python3 scripts/summarize_shop_data.py --data-dir <数据目录>` 刷新看板摘要。
- **详细说明**：模块清单（`overview`、`note_attribution`、`product_search`）、落盘目录与口径见 [references/usage.md](references/usage.md)「千帆数据导出命令」节。

## 店铺分类装修（`category-decorate`）

- **触发条件**：按本地规则表对店铺商品进行自定义分类创建与商品归组。
- **执行约束**：执行三段闸门——先 `--mode plan` 校验规则（每个分类名不超过千帆 5 字上限、不重名、至少 2 个非空分类买家侧才可见），再 `--mode draft --keep-page` 在页面建好分类并按商品 ID 勾选、回读数量并截图停在「提交」前，人工核对确认后再由操作人员点击提交或显式传入 `--mode apply --submit` 上线。
- **详细说明**：分类规则 JSON 格式与三段执行命令见 [references/usage.md](references/usage.md)「店铺分类装修命令」节。

## 异常、会话过期与审计

- **触发条件**：执行中遇到千帆「页面过期提醒」、登录失效、加载遮罩或未知弹窗。
- **执行约束**：只读页面遇到「页面过期提醒」最多自动刷新 1 次并复核 `shop_name`，刷新后仍异常或跳转登录页即停机并保存 `failure-visible.png` 与 `.json` 留证；仅允许对已识别的普通功能引导点击「跳过」，未知弹窗或安全协议一律停止并保留现场。审计日志自动脱敏，不记录凭据或敏感链接。
- **详细说明**：常见页面异常与排障对照见 [references/usage.md](references/usage.md)「排障与多店节奏」节。
